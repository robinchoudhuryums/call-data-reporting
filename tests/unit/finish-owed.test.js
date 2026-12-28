'use strict';

// FWO-1..5 (broad-scan cycle 262, Expansion H2 / G6): "Finish what is owed" --
// one action that works through what the History Status tab says history is
// still owed, from its own trigger, with nobody answering prompts.
//
// What a defect here costs, in order:
//   1. it deletes or rebuilds something nobody queued      (unattended damage)
//   2. it loops: the same date, the same step, every run   (quota, and a queue that never closes)
//   3. it ends in silence: no email, no row, no trigger    (the BRS-1 failure)
//   4. it releases something a person was holding          (BULK_HOLD_NEON)
//   5. the bulk run's UI path changes behaviour            (it shares the core)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import',
  files: ['buildDQEHistoricalData.js', 'autoImport.js', 'NeonMirror.js', 'bulkNeonFinish.js', 'historyStatus.js', 'finishOwed.js', 'runLedger.js'] });
const SRC = function (rel) { return fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', rel), 'utf8'); };
const plain = function (v) { return JSON.parse(JSON.stringify(v)); };
const PH_HEADER = ['Timestamp', 'Step', 'Status', 'Rows', 'Duration (ms)', 'Notes'];
const HANDLER = 'runFinishOwed_';

// Every global a test may replace, captured once so each test starts from the real code.
const STUBBABLE = ['processNewImport', 'processBatchArchive', 'appendToAuditLog', 'historyStatusBuild_', 'bulkQueueRun_',
  'bulkNeonContinue_', 'bulkNeonQueueDates_', 'nmDrainQueue_', 'makeDateWhole_', 'mirrorCdrForDate_', 'mirrorQcdForDate_',
  'bnRun_', 'bnHoldOn_', 'sortHistoryAfterArchive_', 'processPendingImports_', 'historyStatusPublishSafe_',
  'getReachableNeonConn_', 'foStage_'];
const ORIG = {};
STUBBABLE.forEach(function (k) { ORIG[k] = h.ctx[k]; });
const ORIG_UI = h.ctx.SpreadsheetApp.getUi;

function emptyBuild(dates) {
  const ds = dates || [];
  return { meta: { published: '2026-12-22 09:00:00', neon: 'checked', owedYou: 0, owedAuto: 0, notShown: 0, from: '', to: '', notes: [] },
    rows: [], dates: ds,
    owedYou: ds.filter(function (d) { return d.needs === 'you'; }).length,
    owedAuto: ds.filter(function (d) { return d.needs === 'auto'; }).length };
}

/**
 * A fresh world: a source workbook with the given Call_Legs tabs, a target
 * workbook with empty history sheets, no UI (getUi throws, as in a trigger
 * run), and the heavy engines stubbed unless a test asks for the real one.
 */
function world(opts) {
  opts = opts || {};
  STUBBABLE.forEach(function (k) { h.ctx[k] = ORIG[k]; });
  const srcSheets = {};
  (opts.tabs || []).forEach(function (iso) { srcSheets['Call_Legs_' + iso] = [['h']]; });
  if (!Object.keys(srcSheets).length) srcSheets.Sheet1 = [['']];
  const source = makeFakeSpreadsheet({ sheets: srcSheets });
  source.toast = function () {};
  const target = makeFakeSpreadsheet({ sheets: Object.assign({
    'Raw Data': [['h']], 'CDR Output': [['']], 'DO NOT EDIT!': [['h']],
    'CDR Historical Data': [['h', 'h', 'h']], 'Q Path Historical Data': [['h', 'h', 'h']],
    'QCD Historical Data': [['h', 'h', 'h']], 'CSR Transfer Historical Data': [['h', 'h', 'h']],
    'DQE Historical Data': [['h', 'h']], 'Direct Call History': [['h', 'h']],
    'Pending Archive': [new Array(34).fill('h')],
    'Pipeline Health': [PH_HEADER],
  }, opts.targetSheets || {}) });
  h.state.spreadsheet = source;
  h.state.spreadsheetsById = { TGT: target };
  h.state.props = Object.assign({ TARGET_SS_ID: 'TGT' }, opts.props || {});
  h.state.triggers.length = 0;
  h.state.sentEmails.length = 0;
  h.state.lockBusy = false;
  h.state.lockHeld = false;
  h.ctx.NEON_WRITE_CONFIG = { alertEmail: 'ops@example.com' };
  const alerts = [];
  if (opts.ui) {
    h.ctx.SpreadsheetApp.getUi = function () {
      return { ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO' }, Button: { OK: 'ok', CANCEL: 'cancel', YES: 'yes', NO: 'no' },
        alert: function (title, msg, set) {
          alerts.push({ title: title, msg: msg === undefined ? '' : String(msg), set: set });
          return typeof opts.ui === 'function' ? opts.ui(title, msg, set) : 'ok';
        } };
    };
  } else {
    h.ctx.SpreadsheetApp.getUi = function () { throw new Error('Cannot call SpreadsheetApp.getUi() from this context.'); };
  }
  h.ctx.appendToAuditLog = function () {};
  h.ctx.sortHistoryAfterArchive_ = function () { return ''; };
  h.ctx.historyStatusBuild_ = function () { return emptyBuild(opts.dates); };
  h.ctx.getReachableNeonConn_ = function () { return null; };
  const imports = [];
  h.ctx.processNewImport = function (force, dateStr, silent) {
    imports.push([dateStr, force, silent]);
    const r = (opts.results || {})[dateStr];
    if (r instanceof Error) throw r;
    return r === undefined ? 'DONE: 1s | rows 5' : r;
  };
  return { source: source, target: target, alerts: alerts, imports: imports };
}

function queue(dates, index) {
  h.state.props.bulkQueue = JSON.stringify(dates);
  h.state.props.bulkIndex = String(index || 0);
  h.state.props.bulkReport = '[]';
}
function health(target) {
  return target.getSheetByName('Pipeline Health').getDataRange().getValues().slice(1)
    .map(function (r) { return { step: String(r[1]), status: String(r[2]), rows: r[3], notes: String(r[5]) }; });
}
function session(over) {
  const st = Object.assign({ startedAt: new Date().toISOString(), by: 'menu', stage: 0, runs: 0, kills: 0, busy: 0, inRun: '',
    failStreak: 0, archiveTries: 0, retried: false, neonRetried: false, neonWaits: 0, copyWaits: 0, mirrorRuns: 0,
    healed: 0, wholeDone: false, neonDown: false, log: [], logCut: 0 }, over || {});
  h.state.props.FINISH_OWED_STATE = JSON.stringify(st);
  return st;
}
const state = function () { return h.state.props.FINISH_OWED_STATE ? JSON.parse(h.state.props.FINISH_OWED_STATE) : null; };
const triggers = function () { return h.state.triggers.filter(function (t) { return t.getHandlerFunction() === HANDLER; }); };
/** Runs the trigger body until the session closes (or `max` runs). */
function drive(max) {
  let n = 0;
  while (state() && n < (max || 12)) { h.call(HANDLER); n++; }
  return n;
}
/** The session's Run Ledger rows (RLG-2): [tool, outcome, rows, notes]. */
function ledger(target) {
  const sh = target.getSheetByName('Run Ledger');
  return sh ? sh.getDataRange().getDisplayValues().slice(1).map(function (r) { return [r[2], r[3], r[4], r[5]]; }) : [];
}
const lastMail = function () { return h.state.sentEmails[h.state.sentEmails.length - 1]; };
const finishMails = function () {
  return h.state.sentEmails.filter(function (m) { return String(m.subject).indexOf('Finish what is owed') !== -1; });
};

// ── the bulk run's headless core ────────────────────────────────────────────

test('FWO-1: the bulk run finishes with no UI at all -- a failing date is noted and skipped, never asked about', function () {
  const w = world({ tabs: ['2026-12-08', '2026-12-09', '2026-12-10'],
    results: { '2026-12-09': new Error('Source layout moved') } });
  queue(['2026-12-08', '2026-12-09', '2026-12-10']);
  // A toast needs the spreadsheet UI too: in a trigger run it must not turn every date into a failure.
  w.source.toast = function () { throw new Error('Cannot call toast() from this context.'); };
  const res = plain(h.call('bulkQueueRun_', {}));
  assert.equal(res.state, 'complete');
  assert.deepEqual(w.imports.map(function (c) { return c[0]; }), ['2026-12-08', '2026-12-09', '2026-12-10'], 'the date after the failure still ran');
  assert.deepEqual([res.tally.ok, res.tally.failed], [2, 1]);
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.BULK_FAILED_DATES)), ['2026-12-09'], 'kept for History Status');
  assert.equal(h.state.props.bulkQueue, undefined, 'the run closed');
  assert.equal(h.state.lockHeld, false, 'lock released');
});

test('FWO-1 / FWO-6: three failing dates in a row stop the bulk run with the queue OPEN -- headless and by hand alike', function () {
  const bad = new Error('roster unreadable');
  const dates = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'];
  const results = { '2026-12-02': bad, '2026-12-03': 'PARTIAL | DQE rebuild failed', '2026-12-04': bad };
  let w = world({ tabs: dates, results: results });
  queue(dates);
  const res = plain(h.call('bulkQueueRun_', {}));
  assert.deepEqual([res.state, res.why, res.date, res.failStreak, res.remaining], ['stopped', 'streak', '2026-12-04', 3, 1]);
  assert.equal(w.imports.length, 4, 'the date after the third failure was NOT touched');
  assert.equal(h.state.props.bulkIndex, '4', 'the failed dates are behind the index: they are noted, not re-run');
  assert.deepEqual(JSON.parse(h.state.props.bulkQueue), dates, 'queue still open');
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.BULK_FAILED_DATES)).sort(), ['2026-12-02', '2026-12-03', '2026-12-04']);
  const row = health(w.target).filter(function (r) { return r.step === 'bulkBackfill:paused'; }).pop();
  assert.equal(row.status, 'failure');
  assert.match(row.notes, /stopped after 3 failing dates in a row \(last: 2026-12-04\)/);

  // FWO-6: the UI run stops too. A person still answers each THROWN date, but a
  // "not fully rebuilt" date asks nothing -- so before this the run went on
  // through every date left, each with its rows deleted first.
  w = world({ tabs: dates, results: results, ui: function (title, msg, set) { return set === 'YES_NO' ? 'yes' : 'ok'; } });
  queue(dates);
  let out = plain(h.call('processBulkQueue'));
  assert.deepEqual([out.state, out.why], ['stopped', 'streak']);
  assert.equal(w.imports.length, 4, 'the fifth date was not touched');
  assert.equal(w.alerts.filter(function (a) { return a.set === 'YES_NO'; }).length, 2, 'one Continue? per thrown date, as before');
  const stop = w.alerts[w.alerts.length - 1];
  assert.equal(stop.title, '⛔ Stopped');
  assert.match(stop.msg, /3 dates in a row failed \(last: 2026-12-04\), and 1 date\(s\) are left in the queue/);
  assert.match(stop.msg, /click 'Resume Bulk Processing' to go on with the 1 date\(s\) left/);
  assert.equal(h.state.props.bulkFailStreak, '0', 'going on is the person\'s decision: the count starts again');
  // Resume: the last date runs and the run closes, reporting all three failures.
  out = plain(h.call('processBulkQueue'));
  assert.equal(out.state, 'complete');
  assert.equal(w.imports.length, 5);
  assert.match(w.alerts[w.alerts.length - 1].title, /Bulk finished — 3 date\(s\) FAILED/);
  assert.equal(h.state.props.bulkFailStreak, undefined, 'the count leaves with the queue');

  // A caller can still switch the rule off (0 = never).
  w = world({ tabs: dates, results: results });
  queue(dates);
  assert.equal(plain(h.call('bulkQueueRun_', { maxFailStreak: 0 })).state, 'complete');
  assert.equal(w.imports.length, 5);
});

test('FWO-1: the streak counts in a row -- a rebuilt date resets it, a missing tab does not, and it is queue state across pauses', function () {
  const bad = new Error('x');
  const dates = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
  let w = world({ tabs: dates, results: { '2026-12-01': bad, '2026-12-02': bad, '2026-12-04': bad, '2026-12-05': bad } });
  queue(dates);
  assert.equal(plain(h.call('bulkQueueRun_', {})).state, 'complete', 'two, a success, two: never three in a row');

  w = world({ tabs: dates, results: { '2026-12-01': bad, '2026-12-02': 'MISSING', '2026-12-03': bad, '2026-12-04': bad } });
  queue(dates);
  let res = plain(h.call('bulkQueueRun_', {}));
  assert.deepEqual([res.state, res.date], ['stopped', '2026-12-04'], 'a date with no tab is neither a failure nor a recovery');

  // Across a pause: two failures, a pause, one more -- whichever run (UI or headless) takes each part.
  w = world({ tabs: dates, results: { '2026-12-01': bad, '2026-12-02': bad, '2026-12-03': bad } });
  queue(dates);
  let n = 0;
  res = plain(h.call('bulkQueueRun_', { shouldPause: function () { return ++n > 2; } }));
  assert.deepEqual([res.state, res.index, res.failStreak, h.state.props.bulkFailStreak], ['paused', 2, 2, '2']);
  res = plain(h.call('bulkQueueRun_', {}));
  assert.deepEqual([res.state, res.date, res.failStreak], ['stopped', '2026-12-03', 3], 'two before the pause + one after');

  // A NEW queue starts from zero, whatever an earlier queue left behind.
  w = world({ tabs: dates, results: { '2026-12-01': bad } });
  queue(dates);
  h.state.props.bulkFailStreak = '2';
  assert.equal(plain(h.call('bulkQueueRun_', {})).state, 'complete');

  // The LAST date failing leaves nothing to protect: the run closes and reports it.
  w = world({ tabs: dates, results: { '2026-12-04': bad, '2026-12-05': bad, '2026-12-06': bad } });
  queue(dates);
  assert.equal(plain(h.call('bulkQueueRun_', {})).state, 'complete');
});

test('FWO-1: a headless run pauses when asked, saving its place; a caller that holds the lock is not locked out', function () {
  const dates = ['2026-12-01', '2026-12-02', '2026-12-03'];
  const w = world({ tabs: dates });
  queue(dates);
  let asked = 0;
  const locksBefore = h.state.locks;
  const res = plain(h.call('bulkQueueRun_', { callerHoldsLock: true, shouldPause: function () { return ++asked > 2; } }));
  assert.deepEqual([res.state, res.asked, res.remaining, res.index], ['paused', true, 1, 2]);
  assert.equal(h.state.props.bulkIndex, '2');
  assert.equal(w.imports.length, 2);
  assert.equal(h.state.locks, locksBefore, 'no second tryLock: the script lock is not reentrant');

  h.state.lockBusy = true;
  assert.equal(plain(h.call('bulkQueueRun_', {})).state, 'busy', 'without that flag it takes the lock itself');
  h.state.lockBusy = false;
});

test('FWO-1: the archive runs where there is no UI, and as the standalone archive it closes a finished bulk run', function () {
  const w = world({});
  assert.deepEqual(plain(h.call('processBatchArchive', true, true, { standalone: true })),
    { cdrCount: 0, qpathCount: 0, qcdCount: 0, csrCount: 0 }, 'getUi() throwing is not an error for a silent run');
  // Source pin for the three alerts (each must need BOTH a non-silent run and a UI).
  const src = SRC('cdr-import/autoImport.js');
  const fn = src.slice(src.indexOf('function processBatchArchive('), src.indexOf('\nfunction sortHistoryAfterArchive_('));
  assert.equal((fn.match(/if \(!silent && ui\)/g) || []).length, 3);
  assert.equal((fn.match(/if \(!silent\) (ui\.|\{\s*\n\s*ui\.)/g) || []).length, 0, 'no alert left that would dereference a null ui');
  assert.match(fn, /if \(!callerHoldsLock \|\| \(opts && opts\.standalone\)\) \{/);
  assert.ok(w.target);
});

// ── the pieces it drives ────────────────────────────────────────────────────

test('FWO-2: the Neon copy entry respects the hold switch, retries failed dates only when asked, and says "nothing"', function () {
  world({});
  const seen = [];
  h.ctx.bnRun_ = function (st) { seen.push(plain(st.dates)); return { copied: st.dates.length, done: st.dates.length, failed: 0 }; };
  assert.deepEqual(plain(h.call('bulkNeonContinue_', { retryFailed: true })), { nothing: true, failedKept: 0 });

  h.state.props.BULK_NEON_PENDING = JSON.stringify({ dates: ['2026-12-02'], failed: { '2026-12-01': 'x' }, results: [], unreachableRuns: 5, emailed: 0 });
  h.state.props.BULK_HOLD_NEON = 'true';
  assert.deepEqual(plain(h.call('bulkNeonContinue_', { retryFailed: true })), { held: true, dates: 1, failedKept: 1 });
  assert.equal(seen.length, 0, 'a held copy is never released by an unattended run');

  delete h.state.props.BULK_HOLD_NEON;
  h.call('bulkNeonContinue_', {});
  assert.deepEqual(seen.pop(), ['2026-12-02'], 'failed dates stay set aside unless retryFailed');
  h.call('bulkNeonContinue_', { retryFailed: true });
  assert.deepEqual(seen.pop(), ['2026-12-01', '2026-12-02']);

  h.state.props.BULK_NEON_PENDING = JSON.stringify({ dates: [], failed: { '2026-12-01': 'x' }, results: [], emailed: 0 });
  assert.deepEqual(plain(h.call('bulkNeonContinue_', {})), { nothing: true, failedKept: 1 });
  h.ctx.bnRun_ = function () { throw new Error('boom'); };
  h.state.props.BULK_NEON_PENDING = JSON.stringify({ dates: ['2026-12-02'], failed: {}, results: [], emailed: 0 });
  assert.equal(plain(h.call('bulkNeonContinue_', {})).stopped, true, 'an error ends in the pass\'s own stop (email + row), not a throw');
});

test('FWO-2: the mirror queue drain is callable under a lock the caller holds, and the trigger body still takes its own', function () {
  world({});
  assert.deepEqual(plain(h.call('nmDrainQueue_')), { empty: true });
  const src = SRC('cdr-import/NeonMirror.js');
  const body = src.slice(src.indexOf('function nmDrainQueue_()'), src.indexOf('function runNeonMirrorNow()'));
  assert.equal(body.indexOf('LockService'), -1, 'the core never touches the lock');
  const wrap = src.slice(src.indexOf('function runNeonMirror_()'), src.indexOf('function nmDrainQueue_()'));
  assert.match(wrap, /tryLock\(30000\)[\s\S]*return nmDrainQueue_\(\);[\s\S]*releaseLock\(\)/);
});

test('FWO-3: what the run may do for a date -- narrow on purpose', function () {
  const route = function (owed, tab) { return h.call('hsFinishRoute_', { iso: '2026-12-10', tab: tab !== false }, owed); };
  assert.equal(route([]), '');
  assert.equal(route(['sheet:DQE']), 'whole');
  assert.equal(route(['import']), 'whole');
  assert.equal(route(['neon:inbound_calls', 'list:inbound-export']), 'whole', 'an export tab still to copy does not block it');
  // Another step, the catch-up or a person owns the date.
  ['list:bulk-queue', 'list:pending-archive', 'list:bulk-failed', 'list:import-parked', 'list:import-retry(1/3)',
    'list:bulk-neon(queued)', 'list:bulk-neon(held)', 'list:mirror-queue'].forEach(function (c) {
    assert.equal(route([c, 'sheet:DQE', 'neon:dqe_history']), '', c);
  });
  // No tab: only what the sheets can supply.
  assert.equal(route(['sheet:DQE'], false), '', 'the source is gone');
  assert.equal(route(['import'], false), '');
  assert.equal(route(['sheet:DQE', 'neon:qcd_history'], false), '', 'a missing sheet with no source is a person\'s, whatever else is owed');
  assert.equal(route(['neon:qcd_history', 'neon:dqe_history'], false), 'whole');
  assert.equal(route(['neon:direct_call_history'], false), 'neon-copy');
  assert.equal(route(['neon:call_history_dept', 'neon:direct_call_history'], false), 'whole+neon-copy');
  assert.equal(route(['neon:direct_calls'], false), '', 'the per-call list has no source but the tab');
  assert.equal(route(['neon:qcd_history', 'neon:inbound_calls'], false), 'whole', 'the sheet-sourced part; the rest stays owed');
  assert.equal(route(['neon:inbound_calls'], false), '', '...and is then nothing this may do');
});

test('FWO-5 (FO-262-7): with Neon unread, a mirror failure newer than the build still says the table is owed', function () {
  const base = { iso: '2026-12-16', past: true, weekday: 3, tab: true,
    has: { CDR: true, QPath: true, QCD: true, CSR: true, DQE: true, Direct: true },
    qcdCalls: 30, qcdAnswered: 400, neon: null, neonInRetention: true, phCovers: true, lists: {} };
  const owed = function (ph, over) { return Array.from(h.call('hsOwed_', Object.assign({}, base, { ph: ph }, over || {}))); };
  const ok = function (at) { return { status: 'success', at: at }; };
  const bad = function (at) { return { status: 'failure', at: at }; };
  assert.deepEqual(owed({}), [], 'no record, no judgement');
  assert.deepEqual(owed({ CDR: ok(100), 'CDR:neon': bad(105), QCD: ok(100), 'QCD:neon': bad(106), Direct: ok(100), 'Direct:neon': bad(107) }),
    ['neon:call_history_dept', 'neon:qcd_history', 'neon:direct_call_history']);
  assert.deepEqual(owed({ CDR: ok(200), 'CDR:neon': bad(105) }), [], 'a later re-import superseded the failed mirror');
  assert.deepEqual(owed({ 'QCD:neon': bad(105) }), ['neon:qcd_history'], 'the build row aged out of the scan: the failure stands');
  assert.deepEqual(owed({ CDR: ok(100), 'CDR:neon': bad(105) }, { has: Object.assign({}, base.has, { CDR: false }) }), [],
    'nothing to mirror');
  assert.deepEqual(owed({ CDR: ok(100), 'CDR:neon': bad(105) }, { lists: { mirrorQueue: true } }), ['list:mirror-queue']);
  assert.deepEqual(owed({ CDR: ok(100), 'CDR:neon': bad(105) }, { neonInRetention: false }), []);
  // Neon READ: the counts decide, exactly as before.
  const counts = { call_history_dept: 40, qcd_history: 48, dqe_history: 25, direct_call_history: 12, direct_calls: 80, inbound_calls: 300, outbound_calls: 200 };
  assert.deepEqual(owed({ CDR: ok(100), 'CDR:neon': bad(105) }, { neon: counts, directActivity: 80 }), []);
});

test('FWO-4: archive mirror gaps -- failure rows newer than the step\'s last success, inside the age limit', function () {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const at = function (d) { return new Date(Date.parse(d + 'T10:00:00Z')); };
  const gaps = function (grid) { return plain(h.call('foParseMirrorGaps_', grid, now)); };
  const note = '2026-12-01..2026-12-05 (5 date(s)) | bulk CDR Neon mirror: Neon unreachable';
  assert.deepEqual(gaps([]), []);
  assert.deepEqual(gaps([
    [at('2026-12-10'), 'processBatchArchive:CDR:neon', 'failure', '', '', note],
    [at('2026-12-11'), 'processBatchArchive:QCD:neon', 'failure', '', '', '2026-12-03 (1 date(s)) | bulk QCD Neon mirror: mirror error: x'],
    [at('2026-12-12'), 'bulkBackfill:paused', 'success', 5, '', 'unrelated'],
  ]).map(function (g) { return [g.type, g.from, g.to]; }), [['QCD', '2026-12-03', '2026-12-03'], ['CDR', '2026-12-01', '2026-12-05']]);
  assert.deepEqual(gaps([
    [at('2026-12-10'), 'processBatchArchive:CDR:neon', 'failure', '', '', note],
    [at('2026-12-11'), 'processBatchArchive:CDR:neon', 'success', 5, '', '... re-mirrored'],
  ]), [], 'healed');
  assert.equal(gaps([
    [at('2026-12-11'), 'processBatchArchive:CDR:neon', 'success', 5, '', 'healed'],
    [at('2026-12-12'), 'processBatchArchive:CDR:neon', 'failure', '', '', note],
  ]).length, 1, 'a gap AFTER the heal is open again');
  assert.deepEqual(gaps([[at('2026-10-01'), 'processBatchArchive:CDR:neon', 'failure', '', '', note]]), [], 'too old: left for a person');
  assert.deepEqual(gaps([[at('2026-12-10'), 'processBatchArchive:CDR:neon', 'failure', '', '', '(no dates) (0 date(s)) | x']])
    .map(function (g) { return g.unread; }), [true]);
  assert.deepEqual(plain(h.call('foSpanIsos_', '2026-12-30', '2027-01-02')), ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  assert.equal(h.call('foSpanIsos_', '2026-01-01', '2026-12-31'), null, 'a span that long is not walked');
});

test('FWO-1: the plan says what will be done, what is held, and what is left for a person', function () {
  world({});
  const D = function (iso, owed, route, needs, tab) { return { iso: iso, tab: tab !== false, owed: owed, needs: needs || 'you', action: 'do x', route: route || '' }; };
  const dates = [
    D('2026-12-01', ['list:bulk-queue'], ''),
    D('2026-12-02', ['list:bulk-failed'], ''),
    D('2026-12-03', ['list:bulk-failed'], '', 'you', false),
    D('2026-12-04', ['list:bulk-neon(queued)'], '', 'auto'),
    D('2026-12-05', ['list:bulk-neon(failed)'], ''),
    D('2026-12-06', ['list:mirror-queue'], '', 'auto'),
    D('2026-12-07', ['sheet:DQE'], 'whole'),
    D('2026-12-08', ['neon:direct_call_history'], 'neon-copy', 'you', false),
    D('2026-12-09', ['neon:inbound_calls'], 'whole'),
    D('2026-12-10', ['list:import-parked'], ''),
  ];
  const tried = { '2026-12-09': { codes: 'neon:inbound_calls', n: 2 } };
  let p = plain(h.call('foPlanFrom_', dates, { total: 4, index: 1 }, [{ type: 'CDR', from: '2026-11-20', to: '2026-11-22' }], tried, false));
  const text = p.lines.join('\n');
  assert.match(text, /Bulk run: 3 of 4 date\(s\) still to rebuild/);
  assert.match(text, /Retry, once, 1 date\(s\) a bulk run failed on[^\n]*2026-12-02/);
  assert.doesNotMatch(text, /Retry[^\n]*2026-12-03/, 'no tab, no retry');
  assert.match(text, /Neon copy: 2 date\(s\) \(1 that failed are retried once\)/);
  assert.match(text, /Neon mirror queue: 1 date/);
  assert.match(text, /Archive mirror gaps: CDR 2026-11-20\.\.2026-11-22/);
  assert.match(text, /Make whole: 1 date\(s\)[^\n]*2026-12-07/);
  assert.match(text, /Direct counts to Neon from the sheet[^\n]*2026-12-08/);
  assert.match(text, /Already tried 2 times and still owed, so not tried again: 2026-12-09/);
  assert.deepEqual(p.needsYou, ['2026-12-03', '2026-12-09', '2026-12-10'], 'the failed date with no tab, the tried-out date, the parked import');
  assert.deepEqual([p.whole, p.copy, p.retry], [['2026-12-07'], ['2026-12-08'], ['2026-12-02']]);
  assert.equal(p.steps, 7);

  p = plain(h.call('foPlanFrom_', [D('2026-12-04', ['list:bulk-neon(held)'], '')], { total: 0, index: 0 }, [], {}, true));
  assert.equal(p.steps, 0, 'a held Neon copy alone is nothing this may do');
  assert.match(p.lines.join('\n'), /HELD \(BULK_HOLD_NEON is on\) — left for you/);
  assert.equal(plain(h.call('foPlanFrom_', [], { total: 0, index: 0 }, [], {}, false)).steps, 0);
});

// ── starting and stopping ───────────────────────────────────────────────────

test('FWO-1: the menu item shows the plan first; Cancel changes nothing, OK starts it on its own trigger', function () {
  const dates = [{ iso: '2026-12-07', tab: true, owed: ['sheet:DQE'], needs: 'you', action: 'Make a date whole', route: 'whole' }];
  let w = world({ dates: dates, ui: function (title, msg, set) { return set === 'OK_CANCEL' ? 'cancel' : 'ok'; } });
  let res = plain(h.call('finishWhatIsOwed'));
  assert.equal(res.cancelled, true);
  assert.match(w.alerts[0].msg, /Make whole: 1 date\(s\)[\s\S]*2026-12-07[\s\S]*Start\?/);
  assert.equal(state(), null);
  assert.equal(triggers().length, 0);

  w = world({ dates: dates, ui: true });
  res = plain(h.call('finishWhatIsOwed'));
  assert.equal(res.started, true);
  assert.equal(state().stage, 0);
  assert.equal(triggers().length, 1);
  assert.equal(triggers()[0]._spec.after, 60000);
  assert.equal(w.alerts[w.alerts.length - 1].title, 'Started');
  // RLG-2 (FO-262-23): the start is on record where the dashboard can read it.
  assert.deepEqual(ledger(w.target), [['finishWhatIsOwed', 'started', '', '1 step(s) planned (menu)']]);

  // A second click while it runs does not start a second session.
  res = plain(h.call('finishWhatIsOwed'));
  assert.equal(res.running, true);
  assert.equal(triggers().length, 1);

  // Nothing it may do: no session, and it says what is left for a person.
  w = world({ ui: true, dates: [{ iso: '2026-12-10', tab: true, owed: ['list:import-parked'], needs: 'you', action: 'fix the tab', route: '' }] });
  res = plain(h.call('finishWhatIsOwed'));
  assert.equal(res.nothing, true);
  assert.equal(state(), null);
  assert.match(w.alerts[0].msg, /Left for you: 1 date/);

  // An editor run has nobody to ask and starts; a stale session with no trigger is replaced.
  w = world({ dates: dates });
  session({ stage: 4, log: ['old'] });
  res = plain(h.call('finishWhatIsOwed'));
  assert.equal(res.started, true);
  assert.deepEqual([state().stage, state().log.length, state().by], [0, 0, 'editor']);
});

test('FWO-1: a plan that cannot be read, or a trigger that cannot be created, starts nothing', function () {
  let w = world({ ui: true });
  h.ctx.historyStatusBuild_ = function () { throw new Error('Service Spreadsheets timed out'); };
  assert.equal(plain(h.call('finishWhatIsOwed')).error, true);
  assert.equal(state(), null);
  assert.match(w.alerts[0].msg, /timed out/);

  w = world({ ui: true, dates: [{ iso: '2026-12-07', tab: true, owed: ['sheet:DQE'], needs: 'you', action: 'x', route: 'whole' }] });
  for (let i = 0; i < 20; i++) h.ctx.ScriptApp.newTrigger('other' + i).timeBased().everyHours(1).create();
  assert.equal(plain(h.call('finishWhatIsOwed')).error, true);
  assert.equal(state(), null, 'no session left behind without a trigger to run it');
  assert.match(w.alerts[w.alerts.length - 1].msg, /trigger could not be created/);
});

// ── the run ─────────────────────────────────────────────────────────────────

test('FWO-1: one session takes an open bulk queue to the end -- no prompt, one email, one row, nothing left behind', function () {
  const dates = ['2026-12-08', '2026-12-09'];
  const w = world({ tabs: dates });
  queue(dates);
  session();
  const locks = h.state.locks, releases = h.state.lockReleases;
  const runs = drive();
  assert.equal(runs, 2, 'one wait for Neon (down in this world), then the end');
  assert.equal(w.alerts.length, 0);
  assert.deepEqual(w.imports.map(function (c) { return c.join('/'); }), ['2026-12-08/true/true', '2026-12-09/true/true'], 'the bulk path: force + silent');
  assert.equal(h.state.props.bulkQueue, undefined);
  assert.equal(state(), null);
  assert.equal(triggers().length, 0, 'the fallback trigger is gone once it ends');
  assert.equal(h.state.locks - locks, runs, 'ONE lock per run, for the whole run (it is not reentrant)');
  assert.equal(h.state.lockReleases - releases, runs);
  assert.equal(finishMails().length, 1);
  assert.match(lastMail().subject, /Finish what is owed: done/);
  assert.match(lastMail().body, /Bulk run finished: 2 date\(s\) rebuilt/);
  assert.match(lastMail().body, /No date is waiting on you\./);
  const row = health(w.target).filter(function (r) { return r.step === 'finishOwed'; });
  assert.deepEqual(row.map(function (r) { return r.status; }), ['success']);
  assert.ok(w.target.getSheetByName('History Status'), 'the status tab is republished at the end');
  // The bulk run's dates were handed to the Neon copy (Neon is down here, so they stay queued).
  assert.deepEqual(JSON.parse(h.state.props.BULK_NEON_PENDING).dates, dates);
  // RLG-2: the end is on record -- it closes the 'started' row the menu wrote.
  assert.deepEqual(ledger(w.target), [['finishWhatIsOwed', 'done', '2', 'finished; 0 date(s) still need a person']]);
});

test('FWO-1: a paused bulk run reschedules itself; the failing streak ends the session with the queue open and says why', function () {
  const w = world({ tabs: ['2026-12-01'] });
  queue(['2026-12-01', '2026-12-02']);
  session();
  let calls = 0;
  h.ctx.bulkQueueRun_ = function (io) {
    calls++;
    assert.equal(io.callerHoldsLock, true);
    assert.equal(io.maxFailStreak, undefined, 'the default rule: the same three-in-a-row as the UI run (FWO-6)');
    assert.equal(typeof io.alert, 'undefined', 'headless: nothing to answer');
    if (calls === 1) return { state: 'paused', remaining: 1, index: 1, failStreak: 2 };
    return { state: 'stopped', why: 'streak', date: '2026-12-02', failStreak: 3, remaining: 4 };
  };
  h.call(HANDLER);
  assert.deepEqual([state().stage, state().inRun, state().bulkLeft], [0, '', 1]);
  assert.equal(triggers().length, 1);
  assert.equal(triggers()[0]._spec.after, 60000, 'continues in a minute');
  assert.equal(finishMails().length, 0, 'no email per pause');

  h.call(HANDLER);
  assert.equal(state(), null);
  assert.equal(triggers().length, 0);
  assert.match(lastMail().subject, /STOPPED — needs you/);
  assert.match(lastMail().body, /3 date\(s\) in a row failed \(last: 2026-12-02\), with 4 date\(s\) still queued/);
  const row = health(w.target).filter(function (r) { return r.step === 'finishOwed'; }).pop();
  assert.equal(row.status, 'failure');
  assert.ok(h.state.props.bulkQueue, 'the queue is left open for the next "Finish what is owed…"');
  const end = ledger(w.target).pop();
  assert.deepEqual([end[0], end[1]], ['finishWhatIsOwed', 'STOPPED'], 'RLG-2: a stop that needs a person reads so on Health');
  assert.match(end[3], /3 date\(s\) in a row failed/);
});

test('FWO-1: a final archive that fails is tried once more, then the session stops with the run still open', function () {
  world({});
  queue(['2026-12-01'], 1);
  session();
  h.ctx.bulkQueueRun_ = function () { return { state: 'archive-failed', error: 'Service timed out' }; };
  h.call(HANDLER);
  assert.equal(state().archiveTries, 1);
  assert.equal(triggers()[0]._spec.after, 120000);
  h.call(HANDLER);
  assert.equal(state(), null);
  assert.match(lastMail().body, /final archive failed twice \(Service timed out\)/);
});

test('FWO-1: dates a bulk run failed on are retried ONCE, only while their tabs are held', function () {
  const w = world({ tabs: ['2026-12-02', '2026-12-04'], results: { '2026-12-04': new Error('still broken') } });
  h.state.props.BULK_FAILED_DATES = JSON.stringify({ '2026-12-02': { at: 'x', why: 'a' }, '2026-12-03': { at: 'x', why: 'b' }, '2026-12-04': { at: 'x', why: 'c' } });
  session();
  drive();
  assert.deepEqual(w.imports.map(function (c) { return c[0]; }), ['2026-12-02', '2026-12-04'], '2026-12-03 has no tab: left for a person');
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.BULK_FAILED_DATES)).sort(), ['2026-12-03', '2026-12-04'],
    'the rebuilt date left the list; the one that failed again stays');
  assert.match(lastMail().body, /Retrying 2 date\(s\) a bulk run failed on: 2026-12-02, 2026-12-04/);
  assert.equal(h.state.props.bulkQueue, undefined, 'the retry queue closed');
  assert.equal(w.imports.length, 2, 'once: the date that failed again was not queued a second time');

  // Re-entering the step in the same session (its queue was closed by someone else) does not queue them again.
  const w2 = world({ tabs: ['2026-12-04'] });
  h.state.props.BULK_FAILED_DATES = JSON.stringify({ '2026-12-04': { at: 'x', why: 'c' } });
  session({ stage: 1, retried: true });
  drive();
  assert.equal(w2.imports.length, 0);
});

test('FWO-1: Pending Archive rows no bulk run owns are archived; an archive that throws stops the session', function () {
  let w = world({ targetSheets: { 'Pending Archive': [new Array(34).fill('h'), new Array(34).fill('x')] } });
  let seen = null;
  h.ctx.processBatchArchive = function (silent, holds, opts) { seen = [silent, holds, plain(opts)]; return { cdrCount: 3, qpathCount: 0, qcdCount: 48, csrCount: 2 }; };
  session();
  drive();
  assert.deepEqual(seen, [true, true, { standalone: true }], 'silent, under the session\'s lock, closing as the standalone archive does');
  assert.match(lastMail().body, /Archive: CDR \+3, Q Path \+0, QCD \+48, CSR Transfer \+2\./);

  w = world({ targetSheets: { 'Pending Archive': [new Array(34).fill('h'), new Array(34).fill('x')] } });
  h.ctx.processBatchArchive = function () { throw new Error('append failed'); };
  session();
  drive();
  assert.match(lastMail().subject, /STOPPED/);
  assert.match(lastMail().body, /the archive failed \(append failed\)\. Pending Archive was not cleared/);
  assert.ok(w.target);
});

test('FWO-2: the Neon copy -- held is reported and left, unreachable is waited for once then skipped, a long copy is waited on', function () {
  world({});
  session();
  h.ctx.bulkNeonContinue_ = function () { return { held: true, dates: 4, failedKept: 0 }; };
  drive();
  assert.match(lastMail().body, /Neon copy: 4 date\(s\) are HELD \(BULK_HOLD_NEON is on\) and were left for you/);
  assert.equal((lastMail().body.match(/are HELD/g) || []).length, 1, 'said once, though the step runs twice');

  world({});
  session();
  let n = 0;
  const drained = [];
  h.ctx.bulkNeonContinue_ = function (o) { n++; return { unreachable: true, retrying: true, remaining: 3, retry: o.retryFailed }; };
  h.ctx.nmDrainQueue_ = function () { drained.push(1); return { empty: true }; };
  h.call(HANDLER);
  assert.equal(triggers()[0]._spec.after, 20 * 60000, 'one wait for a cold start or a blip');
  assert.equal(state().stage, 3);
  drive();
  assert.match(lastMail().body, /Neon was unreachable: 3 date\(s\) stay queued for the Neon copy, and the other Neon steps were skipped/);
  assert.equal(drained.length, 0, 'the mirror queue is not hammered while Neon is down');

  world({});
  session();
  n = 0;
  h.ctx.bulkNeonContinue_ = function () { n++; return n < 3 ? { copied: 5, remaining: 9 } : (n === 3 ? { copied: 9, done: 19, failed: 1 } : { nothing: true, failedKept: 1 }); };
  h.call(HANDLER);
  assert.equal(triggers()[0]._spec.after, 120000);
  drive();
  assert.match(lastMail().body, /Neon copy: 19 date\(s\) copied, 1 FAILED/);
  assert.match(lastMail().body, /1 date\(s\) failed again and stay set aside/);
});

test('FWO-2: failed Neon-copy dates are retried on the first pass only', function () {
  world({});
  session();
  const asked = [];
  h.ctx.bulkNeonContinue_ = function (o) { asked.push(!!o.retryFailed); return asked.length === 1 ? { copied: 1, done: 1, failed: 1 } : { nothing: true, failedKept: 1 }; };
  drive();
  assert.deepEqual(asked, [true, false]);
});

test('FWO-2: the mirror queue is drained under the session\'s lock, continuing while it makes progress', function () {
  world({});
  session();
  let n = 0;
  h.ctx.nmDrainQueue_ = function () { n++; return n === 1 ? { done: 4, left: 6, gaveUp: 0, unbudgeted: 6 } : (n === 2 ? { done: 6, left: 1, gaveUp: 1, unbudgeted: 0 } : { empty: true }); };
  h.call(HANDLER);
  assert.equal(state().stage, 4);
  assert.equal(triggers()[0]._spec.after, 60000);
  drive();
  assert.match(lastMail().body, /Neon mirror queue: 10 date\(s\) mirrored, 1 row\(s\) still queued[^\n]*, 1 date\(s\) given up/);
});

test('FWO-4: an archive mirror gap is re-mirrored from the sheet and closed with a success row under its own step', function () {
  const gapNote = '2026-12-01..2026-12-03 (3 date(s)) | bulk CDR Neon mirror: Neon unreachable -- the sheet rows are written';
  const sheets = function () {
    return {
      'Pipeline Health': [PH_HEADER, [new Date(), 'processBatchArchive:CDR:neon', 'failure', '', '', gapNote]],
      'CDR Historical Data': [['h', 'h', 'Date'], ['', '', '12/1/2026'], ['', '', '12/3/2026'], ['', '', '12/9/2026']],
    };
  };
  let w = world({ targetSheets: sheets(), props: { NEON_HOST: 'x' } });
  const mirrored = [];
  h.ctx.mirrorCdrForDate_ = function (ss, iso) { mirrored.push(iso); return { rows: 7 }; };
  session();
  drive();
  assert.deepEqual(mirrored, ['2026-12-01', '2026-12-03'], 'the dates in the span that the sheet holds -- not 12-02, not 12-09');
  let rows = health(w.target).filter(function (r) { return r.step === 'processBatchArchive:CDR:neon'; });
  assert.deepEqual(rows.map(function (r) { return r.status; }), ['failure', 'success']);
  assert.match(rows[1].notes, /^2026-12-01\.\.2026-12-03 \(2 date\(s\)\) \| re-mirrored from the sheet by Finish what is owed/);
  assert.match(lastMail().body, /Archive mirror gap \(CDR\): 2 date\(s\) re-mirrored to Neon from the sheet\./);
  // Healed: the next session finds no gap.
  mirrored.length = 0;
  session();
  drive();
  assert.deepEqual(mirrored, []);

  // Neon goes away mid-way: no success row, and the gap stays open.
  w = world({ targetSheets: sheets(), props: { NEON_HOST: 'x' } });
  h.ctx.mirrorCdrForDate_ = function (ss, iso) { return iso === '2026-12-03' ? { unreachable: true } : { rows: 7 }; };
  session();
  drive();
  rows = health(w.target).filter(function (r) { return r.step === 'processBatchArchive:CDR:neon'; });
  assert.deepEqual(rows.map(function (r) { return r.status; }), ['failure'], 'not closed');
  assert.match(lastMail().body, /Archive mirror gap \(CDR\): 1 date\(s\) re-mirrored, 1 NOT \(Neon unreachable\)/);

  // No Neon configured: nothing to mirror to, nothing attempted.
  w = world({ targetSheets: sheets() });
  let called = 0;
  h.ctx.mirrorCdrForDate_ = function () { called++; return { rows: 1 }; };
  session();
  drive();
  assert.equal(called, 0);
});

test('FWO-3: fixable dates are made whole oldest first; a date that stays owed is tried twice, then left for a person', function () {
  const D = function (iso, owed, route) { return { iso: iso, tab: true, owed: owed, needs: 'you', action: 'CDR Tools → Make a date whole… (' + iso + ').', route: route }; };
  const dates = [D('2026-12-12', ['neon:inbound_calls'], 'whole'), D('2026-12-10', ['sheet:DQE'], 'whole'),
    D('2026-12-11', ['list:import-parked'], ''), D('2026-12-09', ['neon:direct_call_history'], 'neon-copy')];
  const made = [];
  const queued = [];
  const setup = function () {
    world({ dates: dates });
    h.ctx.makeDateWhole_ = function (iso) { made.push(iso); return { whole: iso === '2026-12-10' }; };
    h.ctx.bulkNeonQueueDates_ = function (ds) { queued.push(plain(ds)); return ['queued']; };
    session();
  };
  setup();
  drive();
  assert.deepEqual(made, ['2026-12-10', '2026-12-12'], 'oldest first (its tab is pruned soonest); the parked date is not touched');
  assert.deepEqual(queued, [['2026-12-09']], 'no tab: the Direct counts go through the Neon copy');
  assert.match(lastMail().body, /Made whole: 1 date\(s\): 2026-12-10/);
  assert.match(lastMail().body, /Tried and still owed: 1 date\(s\): 2026-12-12/);
  assert.match(lastMail().body, /2026-12-12: [^\n]*\[tried here 1 time\(s\); owed: neon:inbound_calls\]/);
  assert.match(lastMail().body, /the\s+rule that decides what a date is owed is misjudging it/);
  let tried = JSON.parse(h.state.props.FINISH_OWED_TRIED);
  assert.deepEqual([tried['2026-12-12'].n, tried['2026-12-12'].codes], [1, 'neon:inbound_calls']);
  assert.equal(tried['2026-12-10'], undefined, 'a date made whole leaves the ledger');

  // Second session: still owed for the same codes -> second and LAST try.
  const keep = h.state.props.FINISH_OWED_TRIED;
  made.length = 0;
  setup();
  h.state.props.FINISH_OWED_TRIED = keep;
  drive();
  assert.ok(made.indexOf('2026-12-12') !== -1);
  tried = JSON.parse(h.state.props.FINISH_OWED_TRIED);
  assert.equal(tried['2026-12-12'].n, 2);

  // Third session: not tried again -- never a loop.
  const keep2 = h.state.props.FINISH_OWED_TRIED;
  made.length = 0;
  setup();
  h.state.props.FINISH_OWED_TRIED = keep2;
  drive();
  assert.equal(made.indexOf('2026-12-12'), -1, 'tried out');
  assert.equal(JSON.parse(h.state.props.FINISH_OWED_TRIED)['2026-12-12'].n, 2);

  // ...unless what it owes CHANGES.
  made.length = 0;
  world({ dates: [D('2026-12-12', ['neon:inbound_calls', 'neon:outbound_calls'], 'whole')] });
  h.ctx.makeDateWhole_ = function (iso) { made.push(iso); return { whole: false }; };
  h.state.props.FINISH_OWED_TRIED = keep2;
  session();
  drive();
  assert.deepEqual(made, ['2026-12-12']);
  assert.equal(JSON.parse(h.state.props.FINISH_OWED_TRIED)['2026-12-12'].n, 1, 'a new set of codes starts its own count');
});

test('FWO-3: at most thirty dates a session, and a date that throws counts as tried, not as a crash', function () {
  const dates = [];
  for (let i = 1; i <= 35; i++) {
    const iso = '2026-11-' + String(i > 30 ? i - 30 : i).padStart(2, '0');
    dates.push({ iso: i > 30 ? iso.replace('2026-11', '2026-12') : iso, tab: true, owed: ['sheet:DQE'], needs: 'you', action: 'x', route: 'whole' });
  }
  world({ dates: dates });
  let n = 0;
  h.ctx.makeDateWhole_ = function (iso) { n++; if (iso === '2026-11-02') throw new Error('boom'); return { whole: true }; };
  session();
  drive();
  assert.equal(n, 30);
  assert.match(lastMail().subject, /Finish what is owed: done/);
  assert.match(lastMail().body, /5 more date\(s\) were not reached \(30 a run\)/);
  assert.equal(JSON.parse(h.state.props.FINISH_OWED_TRIED)['2026-11-02'].n, 1);
});

test('FWO-3: with Neon down, the status is built without it and the Neon copy hand-off still queues', function () {
  world({ dates: [{ iso: '2026-12-10', tab: true, owed: ['sheet:DQE'], needs: 'you', action: 'x', route: 'whole' }] });
  const opts = [];
  h.ctx.historyStatusBuild_ = function (ss, o) { opts.push(plain(o || {})); return emptyBuild([{ iso: '2026-12-10', tab: true, owed: ['sheet:DQE'], needs: 'you', action: 'x', route: 'whole' }]); };
  h.ctx.bulkNeonContinue_ = function () { return { unreachable: true, remaining: 1 }; };
  h.ctx.makeDateWhole_ = function () { return { whole: true }; };
  session({ neonWaits: 1 });
  drive();
  assert.ok(opts.length >= 2);
  opts.forEach(function (o) { assert.deepEqual(o, { neon: false }, 'no second wait on a database that is down'); });
});

// ── never silent, never endless ─────────────────────────────────────────────

test('FWO-1: every run sets a fallback trigger first, so a killed run is picked up -- and three in a row end it', function () {
  const w = world({});
  session();
  let during = null;
  h.ctx.foStage_ = function () { during = triggers().map(function (t) { return t._spec.after; }); return {}; };
  h.call(HANDLER);
  assert.deepEqual(during, [45 * 60000], 'while a step runs, a trigger past the execution ceiling is already waiting');

  // A run that never reached its end left inRun set.
  session({ stage: 3, inRun: '2026-12-22T10:00:00.000Z', kills: 0, runs: 4 });
  h.ctx.foStage_ = function () { return { again: 1 }; };
  h.call(HANDLER);
  assert.deepEqual([state().kills, state().inRun], [0, ''], 'a run that ends cleanly clears the count');
  assert.match(state().log[0], /did not reach its end \(step: neon\) — continued from there/);

  session({ stage: 3, inRun: '2026-12-22T10:00:00.000Z', kills: 2, runs: 4 });
  h.call(HANDLER);
  assert.equal(state(), null);
  assert.match(lastMail().subject, /STOPPED/);
  assert.match(lastMail().body, /3 runs in a row did not reach their end at step "neon"/);
  assert.equal(health(w.target).filter(function (r) { return r.step === 'finishOwed'; }).pop().status, 'failure');
  assert.equal(triggers().length, 0);
});

test('FWO-1: it yields to the daily import -- a waiting catch-up pauses the bulk run and the next run leaves the lock free', function () {
  const dates = ['2026-12-01', '2026-12-02', '2026-12-03'];
  const w = world({ tabs: dates });
  queue(dates);
  session();
  // The daily import found the lock held while the first date ran, and scheduled its catch-up (ING-4).
  h.ctx.processNewImport = function (force, dateStr) {
    w.imports.push(dateStr);
    h.ctx.ScriptApp.newTrigger('runPendingImportCatchUp_').timeBased().after(120000).create();
    return 'DONE: 1s';
  };
  h.call(HANDLER);
  assert.deepEqual(w.imports, ['2026-12-01'], 'the next date did not start');
  assert.equal(triggers()[0]._spec.after, 60000);
  h.call(HANDLER);
  assert.deepEqual(w.imports, ['2026-12-01'], 'this run did no work at all');
  assert.deepEqual([state().yields, state().runs, state().inRun], [1, 1, ''], 'a wait is not a run and not a killed run');
  assert.equal(triggers()[0]._spec.after, 8 * 60000);
  assert.equal(h.state.lockHeld, false, 'the lock is free for the import');
  // The catch-up ran (its trigger is gone): the bulk run continues.
  h.state.triggers = h.state.triggers.filter(function (t) { return t.getHandlerFunction() !== 'runPendingImportCatchUp_'; });
  h.ctx.processNewImport = function (force, dateStr) { w.imports.push(dateStr); return 'DONE: 1s'; };
  h.ctx.bulkNeonContinue_ = function () { return { nothing: true }; };
  drive();
  assert.deepEqual(w.imports, dates);
  assert.match(lastMail().body, /It waited 1 time\(s\) to let the daily import run first\./);

  // A catch-up that never clears does not hold it for ever: six waits, then it carries on.
  world({ tabs: dates });
  queue(dates);
  session({ yields: 6 });
  h.ctx.ScriptApp.newTrigger('runPendingImportCatchUp_').timeBased().after(120000).create();
  let ran = 0;
  h.ctx.bulkQueueRun_ = function () { ran++; return { state: 'paused', remaining: 3, index: 0, failStreak: 0 }; };
  h.call(HANDLER);
  assert.equal(ran, 1);
});

test('FWO-1: it gives up after too many runs or too long, on an unexpected error, and when the lock is never free', function () {
  world({});
  session({ runs: 60, stage: 3 });
  h.call(HANDLER);
  assert.equal(state(), null);
  assert.match(lastMail().body, /still not done after 60 runs/);

  world({});
  session({ startedAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString(), runs: 3 });
  h.call(HANDLER);
  assert.match(lastMail().body, /still not done after 3 runs \/ 25 h/);

  world({});
  session();
  h.ctx.foStage_ = function () { throw new Error('ReferenceError: x is not defined'); };
  h.call(HANDLER);
  assert.equal(state(), null);
  assert.match(lastMail().body, /an unexpected error: ReferenceError: x is not defined/);
  assert.equal(h.state.lockHeld, false);
  assert.equal(triggers().length, 0);

  world({});
  session();
  h.state.lockBusy = true;
  h.call(HANDLER);
  assert.equal(state().busy, 1);
  assert.equal(triggers()[0]._spec.after, 5 * 60000);
  assert.equal(finishMails().length, 0);
  session({ busy: 23 });
  h.call(HANDLER);
  assert.equal(state(), null);
  assert.match(lastMail().body, /another import held the script lock on 24 runs in a row/);
  h.state.lockBusy = false;
});

test('FWO-1: the trigger with no session does nothing; the state never outgrows one property value', function () {
  world({});
  h.state.props.FINISH_OWED_STOP = 'x';
  assert.deepEqual(plain(h.call(HANDLER)), { nothing: true });
  assert.equal(h.state.props.FINISH_OWED_STOP, undefined);
  assert.equal(finishMails().length, 0);

  const st = session();
  for (let i = 0; i < 200; i++) st.log.push('x'.repeat(170) + i);
  h.call('foStateWrite_', st);
  assert.ok(h.state.props.FINISH_OWED_STATE.length <= 8000);
  const back = state();
  assert.ok(back.logCut > 0 && back.log.length > 0);
  assert.equal(back.log[back.log.length - 1], st.log[st.log.length - 1] || back.log[back.log.length - 1], 'the newest lines are the ones kept');
});

test('FWO-1: Stop -- a session between runs is closed at once; one in flight stops before its next date and says what it did', function () {
  let w = world({ ui: true });
  session({ stage: 3, log: ['Bulk run finished: 2 date(s) rebuilt; archived.'] });
  h.ctx.ScriptApp.newTrigger(HANDLER).timeBased().after(60000).create();
  let res = plain(h.call('stopFinishOwed'));
  assert.equal(res.stopped, true);
  assert.equal(state(), null);
  assert.equal(triggers().length, 0);
  assert.match(w.alerts[0].msg, /Bulk run finished: 2 date\(s\) rebuilt/);
  assert.equal(plain(h.call('stopFinishOwed')).nothing, true);

  // In flight: the flag is set, and the bulk core is told to pause through shouldPause.
  w = world({ ui: true, tabs: ['2026-12-01', '2026-12-02', '2026-12-03'] });
  queue(['2026-12-01', '2026-12-02', '2026-12-03']);
  session({ inRun: new Date().toISOString() });
  res = plain(h.call('stopFinishOwed'));
  assert.equal(res.stopping, true);
  assert.ok(h.state.props.FINISH_OWED_STOP);
  assert.equal(triggers().length, 1, 'a closing run is scheduled in case nothing is executing');

  // The run that IS executing sees the flag at its next date.
  w = world({ tabs: ['2026-12-01', '2026-12-02', '2026-12-03'] });
  queue(['2026-12-01', '2026-12-02', '2026-12-03']);
  session();
  h.ctx.processNewImport = function (force, dateStr) { w.imports.push(dateStr); h.state.props.FINISH_OWED_STOP = 'now'; return 'DONE: 1s'; };
  h.call(HANDLER);
  assert.deepEqual(w.imports, ['2026-12-01'], 'the in-flight date finished; the next one did not start');
  assert.equal(state(), null);
  assert.equal(h.state.props.FINISH_OWED_STOP, undefined);
  assert.match(lastMail().subject, /stopped by request/);
  assert.match(lastMail().body, /Bulk run: 2 date\(s\) are still queued\./);
  assert.deepEqual([h.state.props.bulkIndex, JSON.parse(h.state.props.bulkQueue).length], ['1', 3], 'the queue is open where it stopped');
  assert.equal(health(w.target).filter(function (r) { return r.step === 'finishOwed'; }).pop().status, 'success', 'a requested stop is not a failure');
  assert.deepEqual(ledger(w.target).pop().slice(0, 2), ['finishWhatIsOwed', 'stopped']);
});

test('FWO-1: the closing email lists what still needs a person, and says so when the status could not be republished', function () {
  const st = { startedAt: 'S', by: 'menu', runs: 3, log: ['a', 'b'], logCut: 2 };
  const built = emptyBuild([
    { iso: '2026-12-10', owed: ['list:import-parked'], needs: 'you', action: 'Fix the tab.' },
    { iso: '2026-12-11', owed: ['list:mirror-queue'], needs: 'auto', action: 'drains' },
  ]);
  let body = h.call('foReportBody_', st, {}, built, 'E');
  assert.match(body, /^It is done: everything it may do by itself has been done\./);
  assert.match(body, /… \(2 earlier line\(s\) not kept\)\n {2}• a\n {2}• b/);
  assert.match(body, /Still needs you \(1 date\(s\)[^\n]*\n {2}2026-12-10: Fix the tab\./);
  assert.match(body, /1 date\(s\) are clearing on their own\./);
  assert.doesNotMatch(body, /misjudging/, 'only said when a date was actually tried');
  body = h.call('foReportBody_', st, { failed: 'x happened' }, null, 'E');
  assert.match(body, /^It STOPPED and needs you: x happened\./);
  assert.match(body, /could NOT be republished — run CDR Tools → Refresh History Status/);
});

test('FWO-1: no email address configured is not a crash -- the row and the log still record the end', function () {
  const w = world({});
  h.ctx.NEON_WRITE_CONFIG = {};
  session();
  drive();
  assert.equal(state(), null);
  assert.equal(h.state.sentEmails.length, 0);
  assert.equal(health(w.target).filter(function (r) { return r.step === 'finishOwed'; }).length, 1);
});

// ── follow-ons folded in ────────────────────────────────────────────────────

test('FWO-5 (FO-262-10): the catch-up trigger republishes History Status when it had time left', function () {
  world({});
  const published = [];
  h.ctx.processPendingImports_ = function () { return 'DONE'; };
  h.ctx.historyStatusPublishSafe_ = function (source) { published.push(source); return null; };
  h.call('runPendingImportCatchUp_');
  assert.deepEqual(published, ['catch-up import']);
  assert.equal(h.state.lockHeld, false);
  // Out of budget: the publish is skipped (the nightly prune does it).
  published.length = 0;
  h.state.props.BULK_TIME_LIMIT_MS = '60000';
  const realNow = h.ctx.Date.now;
  let t = 1000000;
  h.ctx.Date.now = function () { t += 61000; return t; };
  try { h.call('runPendingImportCatchUp_'); } finally { h.ctx.Date.now = realNow; }
  assert.deepEqual(published, []);
});

test('FWO-1: wiring -- menu items, registered properties, and the status module hands the run its data', function () {
  const menu = SRC('cdr-import/CDR Tools.js');
  assert.match(menu, /\.addItem\("Finish what is owed…", "finishWhatIsOwed"\)/);
  assert.match(menu, /\.addItem\('Stop finishing what is owed',\s+'stopFinishOwed'\)/);
  const reg = SRC('cdr-import/propRegistry.js');
  ['FINISH_OWED_STATE', 'FINISH_OWED_STOP', 'FINISH_OWED_TRIED'].forEach(function (k) { assert.match(reg, new RegExp(k + ": 'engine'")); });
  // The stage list and the dispatcher agree (a stage with no handler would be skipped in silence).
  const stages = plain(h.ctx.FINISH_OWED_STAGES_);
  assert.deepEqual(stages, ['bulk', 'retry', 'archive', 'neon', 'mirror', 'gaps', 'whole', 'neon2', 'mirror2', 'report']);
  const src = SRC('cdr-import/finishOwed.js');
  const disp = src.slice(src.indexOf('function foStage_('), src.indexOf('// ── steps'));
  stages.filter(function (s) { return s !== 'report'; }).forEach(function (s) { assert.ok(disp.indexOf("'" + s + "'") !== -1, s); });
  // historyStatusBuild_ returns the per-date judgement as data (the run never parses the tab).
  const hs = SRC('cdr-import/historyStatus.js');
  assert.match(hs, /dates\.push\(\{ iso: iso, tab: d\.tab, owed: owed, needs: next\.needs, action: next\.action, route: hsFinishRoute_\(d, owed\) \}\)/);
  assert.equal(src.indexOf("getSheetByName(HISTORY_STATUS_SHEET_)"), -1, 'the run decides from a fresh build, never from the published tab');
});
