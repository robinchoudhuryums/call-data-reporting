'use strict';

// HST-1 (broad-scan cycle 262, Expansion H1 / G2): the `History Status` tab --
// one per-date view of what history holds and what it is still owed -- and the
// dashboard's `history-owed` Health row that reads it.
//
// What a defect here costs, in order:
//   1. a date that IS owed something reads clean        (the view exists to stop this)
//   2. a legitimately empty piece reads as owed forever (a Health row nobody trusts)
//   3. the publish throws inside a path it rides on     (the daily import, the prune)
//   4. the two projects disagree about the tab's layout (the row reads nothing)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import',
  files: ['buildDQEHistoricalData.js', 'autoImport.js', 'NeonMirror.js', 'bulkNeonFinish.js', 'historyStatus.js'] });
const TODAY = '2026-12-18';   // a Friday
h.ctx.pendingImportTodayIso_ = function () { return TODAY; };

const dash = loadGas({ files: ['Config.gs', 'Util.gs', 'SystemHealth.gs'] });
const SRC = function (rel) { return fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', rel), 'utf8'); };
const plain = function (v) { return JSON.parse(JSON.stringify(v)); };

function withStubs(stubs, fn) {
  const saved = {};
  Object.keys(stubs).forEach(function (k) { saved[k] = h.ctx[k]; h.ctx[k] = stubs[k]; });
  try { return fn(); } finally { Object.keys(saved).forEach(function (k) { h.ctx[k] = saved[k]; }); }
}

// A weekday with everything in place; tests override what they are about.
function day(over) {
  const d = {
    iso: '2026-12-16', past: true, weekday: 3, tab: true,
    has: { CDR: true, QPath: true, QCD: true, CSR: true, DQE: true, Direct: true },
    qcdCalls: 30, qcdAnswered: 400,
    neon: { call_history_dept: 40, qcd_history: 48, dqe_history: 25, direct_call_history: 12,
            direct_calls: 80, inbound_calls: 300, outbound_calls: 200 },
    neonInRetention: true, directActivity: 80,
    ph: {}, phCovers: true, lists: {},
  };
  Object.keys(over || {}).forEach(function (k) {
    d[k] = (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k]) && d[k] && typeof d[k] === 'object')
      ? Object.assign({}, d[k], over[k]) : over[k];
  });
  return d;
}
const owed = function (over) { return Array.from(h.call('hsOwed_', day(over))); };
const fail = { status: 'failure', at: 1 };
const ok = { status: 'success', at: 1 };

// ── the owed rule ───────────────────────────────────────────────────────────

test('HST-1: a whole date owes nothing', function () {
  assert.deepEqual(owed(), []);
});

test('HST-1: a weekend that built nothing is not owed its empty sheets', function () {
  // Saturday: the tab exists, QCD wrote its 48 zero rows, DQE logged a rows:0 success.
  assert.deepEqual(owed({
    weekday: 6, has: { CDR: false, QPath: false, CSR: false, DQE: false, Direct: false },
    qcdCalls: 0, ph: { DQE: ok, Direct: ok },
    neon: { call_history_dept: 0, dqe_history: 0, direct_call_history: 0, direct_calls: 0, inbound_calls: 0, outbound_calls: 0 },
    directActivity: 0,
  }), [], 'missing is not owed without evidence the piece should exist');
});

test('HST-1: a tab nothing was built from is owed its import; no tab and nothing held is an empty day', function () {
  const none = { CDR: false, QPath: false, QCD: false, CSR: false, DQE: false, Direct: false };
  assert.deepEqual(owed({ has: none, neon: null }), ['import']);
  assert.deepEqual(owed({ has: none, neon: null, tab: false }), [], 'Sheet coverage (#52) owns empty workdays');
  assert.deepEqual(owed({ has: none, neon: null, past: false }), [], "today's tab has not had its import yet");
});

test('HST-1: a missing sheet is owed only with evidence it should be there', function () {
  assert.deepEqual(owed({ has: { QCD: false }, neon: null }), ['sheet:QCD'], 'QCD writes on every import');
  assert.deepEqual(owed({ has: { CSR: false, CDR: false }, neon: null }), [], 'CSR / CDR can be legitimately empty');
  assert.deepEqual(owed({ has: { CSR: false }, ph: { CSR: fail }, neon: null }), ['sheet:CSR']);
  assert.deepEqual(owed({ has: { DQE: false }, ph: { DQE: fail, Direct: ok }, neon: null }), ['sheet:DQE']);
  assert.deepEqual(owed({ has: { DQE: false }, ph: { DQE: ok, Direct: ok }, neon: null }), [],
    'a rows:0 DQE success is a day with nothing to build (INV-44)');
  assert.deepEqual(owed({ has: { DQE: false }, ph: { Direct: ok }, neon: null }), ['sheet:DQE'],
    'calls in QCD and no DQE build on record');
  assert.deepEqual(owed({ has: { DQE: false }, ph: { Direct: ok }, neon: null, phCovers: false }), [],
    'a date older than the Pipeline Health rows that were read is not judged on a missing row');
  assert.deepEqual(owed({ has: { DQE: false }, ph: { Direct: ok }, neon: null, qcdCalls: 0 }), []);
});

test('HST-1: Direct is owed when the import stopped before it, or its build failed', function () {
  assert.deepEqual(owed({ has: { Direct: false }, neon: null }), ['sheet:Direct'], 'DQE built, no Direct build on record');
  assert.deepEqual(owed({ has: { Direct: false }, ph: { Direct: ok }, neon: null }), [], 'a rows:0 Direct build is a quiet day');
  assert.deepEqual(owed({ has: { Direct: false }, ph: { Direct: fail }, neon: null }), ['sheet:Direct']);
});

test('HST-1: a Neon table with no row for a date its sheet holds is owed; an unread count is not judged', function () {
  assert.deepEqual(owed({ neon: { dqe_history: 0 } }), ['neon:dqe_history']);
  assert.deepEqual(owed({ neon: { call_history_dept: 0, qcd_history: 0 } }), ['neon:call_history_dept', 'neon:qcd_history']);
  assert.deepEqual(owed({ neon: { dqe_history: null } }), [], 'null = could not count');
  assert.deepEqual(owed({ neon: null, has: { Direct: true } }), [], 'Neon not checked at all');
  assert.deepEqual(owed({ neon: { dqe_history: 0 }, has: { DQE: false }, ph: { DQE: ok, Direct: ok } }), [],
    'no sheet rows, so no Neon rows are expected');
  assert.deepEqual(owed({ neon: { dqe_history: 0 }, neonInRetention: false }), [],
    'past the Neon retention floor a zero may be the prune (#57)');
});

test('HST-1 / FO-261-3: a daily Direct write that missed Neon shows as owed', function () {
  assert.deepEqual(owed({ neon: { direct_call_history: 0, direct_calls: 0 }, directActivity: null }),
    ['neon:direct_call_history'], 'the counts are missing; the per-call list is judged once they are back');
  assert.deepEqual(owed({ neon: { direct_calls: 0 } }), ['neon:direct_calls'],
    'the counts hold calls and the per-call list holds none (PCC-1)');
  assert.deepEqual(owed({ neon: { direct_calls: 0 }, directActivity: 0 }), [], 'a day with no direct calls owes no list');
});

test('HST-1: per-call capture is owed only with evidence that calls happened', function () {
  assert.deepEqual(owed({ neon: { inbound_calls: 0, outbound_calls: 0 } }), ['neon:inbound_calls', 'neon:outbound_calls']);
  assert.deepEqual(owed({ neon: { inbound_calls: 0, outbound_calls: 0 }, weekday: 6 }), [], 'a weekend zero is a quiet day');
  assert.deepEqual(owed({ neon: { inbound_calls: 0 }, weekday: 6, ph: { Inbound: fail } }), ['neon:inbound_calls'],
    'a capture that FAILED is owed whatever the weekday');
  assert.deepEqual(owed({ neon: { inbound_calls: 0 }, qcdCalls: 0, ph: { Inbound: fail } }), [],
    'the zero-record day whose delete pass could not reach Neon is not a gap');
  assert.deepEqual(owed({ neon: { outbound_calls: 0 }, qcdAnswered: 3 }), [],
    'a holiday: DQE holds queue-only abandons, nobody was in to dial out');
  assert.deepEqual(owed({ neon: { outbound_calls: 0 }, qcdAnswered: null }), [], 'answered not read = no evidence');
});

test('HST-1: a pending list is named, and covers what it is about to write', function () {
  assert.deepEqual(owed({ lists: { bulkQueue: true }, has: { DQE: false }, neon: { dqe_history: 0 } }),
    ['list:bulk-queue'], 'about to be force-rebuilt: not judged on what it holds now');
  assert.deepEqual(owed({ lists: { pendingArchive: true }, has: { CDR: false, QPath: false, QCD: false, CSR: false } }),
    ['list:pending-archive'], 'its four archive sheets are in Pending Archive');
  assert.deepEqual(owed({ lists: { pendingArchive: true }, neon: null,
                          has: { CDR: false, QPath: false, QCD: false, CSR: false, DQE: false }, ph: { DQE: fail, Direct: ok } }),
    ['list:pending-archive', 'sheet:DQE'], 'a failed DQE build is still named');
  assert.deepEqual(owed({ lists: { bulkNeon: 'held' },
                          neon: { call_history_dept: 0, dqe_history: 0, direct_calls: 0, inbound_calls: 0, outbound_calls: 0 } }),
    ['list:bulk-neon(held)', 'neon:call_history_dept'], 'the copy still to run covers its own five tables only');
  assert.deepEqual(owed({ lists: { mirrorQueue: true }, neon: { call_history_dept: 0, dqe_history: 0, inbound_calls: 0 } }),
    ['list:mirror-queue']);
  assert.deepEqual(owed({ lists: { importFail: { n: 2, parked: false }, bulkFailed: true, inboundExport: true } }),
    ['list:bulk-failed', 'list:import-retry(2/3)', 'list:inbound-export']);
  assert.deepEqual(owed({ lists: { importFail: { n: 3, parked: true } } }), ['list:import-parked']);
});

// ── the next action ─────────────────────────────────────────────────────────

const next = function (over, codes, ctx) { return plain(h.call('hsNextAction_', day(over), codes, ctx || {})); };

test('HST-1 / FO-262-2: a bulk Neon copy held for a person needs YOU; a queued one is clearing on its own', function () {
  const held = next({}, ['list:bulk-neon(held)']);
  assert.equal(held.needs, 'you');
  assert.match(held.action, /Finish Neon copy for the last bulk run/);
  assert.match(held.action, /BULK_HOLD_NEON/);
  assert.equal(next({}, ['list:bulk-neon(queued)']).needs, 'auto');
  assert.equal(next({}, ['list:bulk-neon(stalled)']).needs, 'you', 'queued but nothing is running it');
  assert.match(next({}, ['list:bulk-neon(failed)']).action, /Drop failed Neon-copy dates/);
});

test('HST-1: the action follows what can actually fix the date', function () {
  assert.match(next({}, ['sheet:DQE']).action, /Make a date whole/);
  assert.match(next({ tab: false }, ['sheet:DQE']).action, /re-import the source/, 'no tab, nothing to rebuild from');
  assert.match(next({ tab: false }, ['neon:dqe_history']).action, /re-mirrors from the sheets; no tab is needed/);
  assert.match(next({ tab: false }, ['neon:inbound_calls']).action, /re-import the source/,
    'per-call rows have no sheet behind them');
  assert.match(next({ tab: false }, ['neon:direct_call_history']).action, /backfillDirectCallToNeon/);
  assert.match(next({}, ['list:bulk-failed', 'sheet:DQE']).action, /Manual Export/, 'a failed bulk date is rebuilt, not topped up');
  assert.match(next({}, ['list:bulk-queue', 'list:pending-archive']).action, /Resume Bulk Processing/);
  assert.match(next({}, ['list:pending-archive'], { bulkOpen: true }).action, /Resume Bulk Processing \(it finishes the archive\)/);
  assert.match(next({}, ['list:pending-archive']).action, /Process Batch Archive/);
  assert.match(next({}, ['list:import-parked', 'import']).action, /Manual Export/);
});

test('HST-1: a person wins over something clearing on its own; a retrying import is not yet a person\'s', function () {
  const mixed = next({}, ['list:mirror-queue', 'list:bulk-neon(held)']);
  assert.equal(mixed.needs, 'you');
  const retry = next({}, ['list:import-retry(1/3)', 'import']);
  assert.equal(retry.needs, 'auto', 'the daily catch-up retries it; it parks (and needs you) after its last attempt');
  assert.equal(next({}, ['list:inbound-export']).needs, 'auto');
  assert.deepEqual(next({}, []), { needs: '', action: '' });
});

// ── parsing Pipeline Health ─────────────────────────────────────────────────

test('HST-1: the newest outcome per date and output wins; a -guard row is the same output; :neon is its own', function () {
  const tag = h.call('hsDateTag_', '2026-12-16');
  const other = h.call('hsDateTag_', '2026-12-15');
  const grid = [
    [new Date(2026, 11, 17, 8, 0), 'processIntegratedHistory:DQE', 'failure', '', '', tag + ' | boom'],
    [new Date(2026, 11, 17, 8, 1), 'processIntegratedHistory:Direct', 'success', 4, '', tag + ' | agents=4'],
    [new Date(2026, 11, 17, 8, 2), 'processIntegratedHistory:Direct:neon', 'failure', '', '', tag + ' | mirror unreachable'],
    [new Date(2026, 11, 17, 9, 0), 'bulkBackfill:DQE', 'success', 20, '', tag],
    [new Date(2026, 11, 17, 9, 1), 'bulkBackfill:DQE-guard', 'failure', '', '', other + ' | did NOT produce this date'],
    [new Date(2026, 11, 17, 9, 2), 'inboundExport', 'success', 5, '', '5 replaced, 0 pruned; 2 older changed date(s) still to export: 2026-12-01, 2026-12-02'],
    [new Date(2026, 11, 17, 9, 3), 'retentionPrune', 'success', 1, '', 'deleted 1'],
  ];
  const out = plain(h.call('hsParseHealth_', grid, ['2026-12-16', '2026-12-15']));
  assert.equal(out.byDate['2026-12-16'].DQE.status, 'success', 'the later bulk rebuild supersedes the daily failure');
  assert.equal(out.byDate['2026-12-16'].Direct.status, 'success');
  assert.equal(out.byDate['2026-12-16']['Direct:neon'].status, 'failure');
  assert.equal(out.byDate['2026-12-15'].DQE.status, 'failure', 'a guard row counts for its output');
  assert.deepEqual(Array.from(h.call('hsExportPending_', out.exports.inboundExport)), ['2026-12-01', '2026-12-02']);
  assert.equal(out.exports.outboundExport, null);
  assert.equal(out.oldestAt, new Date(2026, 11, 17, 8, 0).getTime());
});

test('HST-1: cdr-report writes the phrase cdr-import reads back for the export tabs\' pending dates', function () {
  const rep = loadGas({ project: 'cdr-report', files: ['inboundCallsExport.js'] });
  const note = '3 replaced, 0 pruned' + rep.call('exportPendingNote_', ['2026-12-01', '2026-12-03']);
  assert.deepEqual(Array.from(h.call('hsExportPending_', { status: 'success', notes: note })), ['2026-12-01', '2026-12-03']);
  assert.equal(rep.call('exportPendingNote_', []), '', 'nothing waiting leaves the note as it was');
  assert.deepEqual(Array.from(h.call('hsExportPending_', { status: 'failure', notes: note })), [],
    'a failed run says nothing about what is pending');
  const src = SRC('cdr-report/inboundCallsExport.js') + SRC('cdr-report/outboundCallsExport.js');
  assert.equal((src.match(/exportPendingNote_\(res\.pendingList\)/g) || []).length, 2, 'both export runs add it');
});

// ── which dates get a row ───────────────────────────────────────────────────

test('HST-1: the window is yesterday back N days plus every listed date; the cap drops only dates that owe nothing', function () {
  const p = plain(h.call('hsPickDates_', TODAY, 3, ['2026-11-01', '2027-01-01', 'junk'], 0, null));
  assert.deepEqual(p.isos, ['2026-12-17', '2026-12-16', '2026-12-15', '2026-11-01'], 'newest first; a future date is not a row');
  const capped = plain(h.call('hsPickDates_', TODAY, 5, ['2026-11-01'], 3, function (iso) { return iso === '2026-11-01'; }));
  assert.deepEqual(capped.isos, ['2026-12-17', '2026-12-16', '2026-11-01'], 'the listed date survives the cap');
  assert.equal(capped.dropped, 3);
});

test('HST-1: the Rules cell compacts the ledger and says when an output is on older rules', function () {
  assert.equal(h.call('hsRulesCell_', undefined, 1), '—');
  assert.equal(h.call('hsRulesCell_', { DQE: 1, Direct: 1 }, 1), 'v1 (2 outputs)');
  assert.equal(h.call('hsRulesCell_', { DQE: 1 }, 2), 'v1 (1 output) older');
  assert.equal(h.call('hsRulesCell_', { DQE: 2, CSR: 1 }, 2), 'CSR v1, DQE v2 — older: CSR');
});

// ── the bulk run's failed dates ─────────────────────────────────────────────

test('HST-1: a bulk date that failed is kept after the closing alert, and leaves when it rebuilds', function () {
  h.state.props = {};
  h.call('hsBulkFailedNote_', '2026-12-10', 'not fully rebuilt: DQE failed');
  h.call('hsBulkFailedNote_', '2026-12-11', 'x'.repeat(500));
  h.call('hsBulkFailedNote_', 'not-a-date', 'ignored');
  let m = JSON.parse(h.state.props.BULK_FAILED_DATES);
  assert.deepEqual(Object.keys(m).sort(), ['2026-12-10', '2026-12-11']);
  assert.ok(m['2026-12-11'].why.length <= 120, 'the reason is cut so the value stays small');
  h.call('hsBulkFailedClear_', '2026-12-10');
  m = JSON.parse(h.state.props.BULK_FAILED_DATES);
  assert.deepEqual(Object.keys(m), ['2026-12-11']);
  h.call('hsBulkFailedClear_', '2026-12-11');
  assert.equal(h.state.props.BULK_FAILED_DATES, undefined, 'an empty list leaves no property behind');
});

test('HST-1: the failed-dates list keeps the newest dates under its cap', function () {
  h.state.props = {};
  const max = h.ctx.HISTORY_STATUS_BULK_FAILED_MAX_;
  const map = {};
  for (let i = 0; i < max + 5; i++) {
    const d = new Date(Date.UTC(2026, 0, 1 + i));
    map[d.toISOString().slice(0, 10)] = { at: 'x', why: 'y' };
  }
  h.call('hsBulkFailedWrite_', map);
  const kept = Object.keys(JSON.parse(h.state.props.BULK_FAILED_DATES)).sort();
  assert.equal(kept.length, max);
  assert.equal(kept[0], '2026-01-06', 'the oldest five are the ones dropped');
});

test('HST-1: the bulk run notes a failed date, clears a rebuilt one, and publishes when it closes', function () {
  const src = SRC('cdr-import/autoImport.js');
  const run = src.slice(src.indexOf('function bulkQueueRun_(io)'), src.indexOf('function getDateRange('));   // FWO-1: the run's body
  assert.match(run, /startsWith\("PARTIAL"\)[\s\S]{0,700}hsBulkFailedNote_\(dateStr/, 'a PARTIAL date is kept');
  assert.match(run, /Failed \(\$\{e\.message\}\)`\);\s*\n\s*if \(typeof hsBulkFailedNote_ === 'function'\) hsBulkFailedNote_\(dateStr/,
    'a thrown date is kept');
  assert.match(run, /Success \(\$\{time\}\$\{counts\}\)`\);\s*\n\s*if \(typeof hsBulkFailedClear_ === 'function'\) hsBulkFailedClear_\(dateStr\)/);
  const close = run.slice(run.indexOf('props.deleteProperty("bulkReport")'));
  assert.match(close, /historyStatusPublishSafe_\('bulk run closed', targetSS\)/,
    'after the Neon dates are queued (or held), so the tab shows them');
  assert.ok(run.indexOf('bulkNeonQueueDates_(queue)') < run.indexOf("historyStatusPublishSafe_('bulk run closed'"));
});

test('HST-1: every path that changes what a date is owed republishes the tab', function () {
  const auto = SRC('cdr-import/autoImport.js');
  const onChange = auto.slice(auto.indexOf('function onChange(e)'), auto.indexOf('function runManualExport()'));
  assert.match(onChange, /indexOf\('DONE'\) === 0 && typeof historyStatusPublishSafe_ === 'function'\s*\n\s*&& Date\.now\(\) - importStart < bulkTimeLimitMs_\(\)\) \{\s*\n\s*historyStatusPublishSafe_\('daily import'\)/,
    'only after a real import, and never when the import already used the time budget');
  assert.ok(onChange.indexOf('toast(') < onChange.indexOf("historyStatusPublishSafe_('daily import')"), 'after the toast');
  assert.match(auto, /bulkNeonQueueDates_\(bQueue\);[\s\S]{0,300}historyStatusPublishSafe_\('bulk run closed \(archive\)', targetSS\)/);
  const prune = SRC('cdr-import/DeleteOldSheets.js');
  const body = prune.slice(prune.indexOf('function runRetentionPrune_()'), prune.indexOf('function runRetentionPruneNow()'));
  assert.match(body, /historyStatusPublishSafe_\('nightly prune'\)/);
  const bn = SRC('cdr-import/bulkNeonFinish.js');
  assert.match(bn.slice(bn.indexOf('function bnFinish_(')), /historyStatusPublishSafe_\('bulk Neon copy'\)/);
  assert.match(bn.slice(bn.indexOf('function bnStopped_('), bn.indexOf('function bulkNeonPendingDatesStrict_')),
    /historyStatusPublishSafe_\('bulk Neon copy stopped', null, \{ neon: false \}\)/,
    'a stopped pass does not probe Neon again to say so');
  assert.match(SRC('cdr-import/CDR Tools.js'), /addItem\("Refresh History Status", "refreshHistoryStatus"\)/);
});

// Driven, not read: the prune's publish sits OUTSIDE its try/catch on purpose,
// so the tab is refreshed on the night the prune itself failed -- the night an
// operator most needs it.
test('HST-1: the nightly prune republishes the tab -- on a clean run and on a failed one', function () {
  const p = loadGas({ project: 'cdr-import', files: ['DeleteOldSheets.js'] });
  const seen = [];
  const health = [];
  p.ctx.historyStatusPublishSafe_ = function (source) { seen.push(source); return null; };
  p.ctx.logPipelineHealthWithFallback_ = function (ss, row) { health.push(row.status); };
  p.ctx.deleteOldCDRSheets = function () { return { deleted: 2, kept: 12 }; };
  p.call('runRetentionPrune_');
  assert.deepEqual(seen, ['nightly prune']);
  assert.deepEqual(health, ['success']);
  p.ctx.deleteOldCDRSheets = function () { throw new Error('Service Spreadsheets timed out'); };
  p.call('runRetentionPrune_');
  assert.deepEqual(seen, ['nightly prune', 'nightly prune'], 'a prune that threw still refreshes the tab');
  assert.deepEqual(health, ['success', 'failure']);
  // and a project copy without the status file (a partial push) prunes as before
  delete p.ctx.historyStatusPublishSafe_;
  p.ctx.deleteOldCDRSheets = function () { return { deleted: 0, kept: 14 }; };
  assert.doesNotThrow(function () { p.call('runRetentionPrune_'); });
});

// ── the publish, end to end ─────────────────────────────────────────────────

const LEDGER_CUR = String(h.ctx.BUILD_LEDGER_RULES_VERSION_);   // the version the build stamps today
const TAGS = {};
['2026-12-17', '2026-12-16', '2026-12-15', '2026-12-10'].forEach(function (iso) { TAGS[iso] = h.call('hsDateTag_', iso); });

function workbooks(opts) {
  opts = opts || {};
  // 12-17 whole; 12-16 lacks DQE (build failed); 12-15 whole in sheets but Neon lacks dqe_history.
  const three = ['12/17/2026', '12/16/2026', '12/15/2026'];
  const col3 = function (dates) { return [['A', 'B', 'Date']].concat(dates.map(function (d) { return ['m', 'x', d]; })); };
  const col2 = function (dates) { return [['A', 'Date']].concat(dates.map(function (d) { return ['m', d]; })); };
  const qcd = [['A', 'B', 'Date', 'Queue', 'E', 'Total', 'Answered', 'Abandoned']];
  three.forEach(function (d) { qcd.push(['m', 'x', d, 'A_Q_CSR', '', 12, 10, 2]); qcd.push(['m', 'x', d, 'A_Q_Sales', '', 0, 0, 0]); });
  const sheets = {
    'CDR Historical Data': col3(three), 'Q Path Historical Data': col3(three), 'QCD Historical Data': qcd,
    'CSR Transfer Historical Data': col3(three),
    'DQE Historical Data': col2(['12/17/2026', '12/15/2026']),
    'Direct Call History': col2(three),
    'Pipeline Health': [['Timestamp', 'Step', 'Status', 'Rows', 'Duration (ms)', 'Notes'],
      [new Date(2026, 11, 17, 7, 0), 'processIntegratedHistory:DQE', 'failure', '', '', TAGS['2026-12-16'] + ' | boom'],
      [new Date(2026, 11, 17, 7, 1), 'processIntegratedHistory:Direct', 'success', 3, '', TAGS['2026-12-16'] + ' | agents=3'],
    ].concat(opts.health || []),
    'Build Ledger': [['Date', 'Output', 'Built At', 'Rules Version', 'Rows', 'Build Stamp'],
      ['2026-12-17', 'DQE', '2026-12-18 07:00:00', LEDGER_CUR, '20', 's'], ['2026-12-17', 'Direct', '2026-12-18 07:00:01', LEDGER_CUR, '4', 's']],
  };
  if (opts.pendingArchive) sheets['Pending Archive'] = opts.pendingArchive;
  if (opts.mirrorQueue) sheets['Neon Mirror Queue'] = opts.mirrorQueue;
  const target = makeFakeSpreadsheet({ timeZone: 'America/Mexico_City', sheets: sheets });
  const srcSheets = { 'Raw Data': [['h']] };
  (opts.tabs || ['2026-12-17', '2026-12-16']).forEach(function (iso) { srcSheets['Call_Legs_' + iso] = [['h'], ['r']]; });
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: srcSheets });
  return target;
}

// A Neon that holds every table for every asked date, except what `gaps` names.
function neonConn(gaps) {
  gaps = gaps || {};
  return function () {
    return {
      prepareStatement: function (sql) {
        const t = /FROM (\w+) WHERE/.exec(sql)[1];
        const isSum = /sum\(/.test(sql);
        let asked = [];
        return {
          setQueryTimeout: queryTimeout(),
          setString: function (i, v) { asked = String(v).split(','); },
          executeQuery: function () {
            if (gaps[t] === 'throw') throw new Error('relation "' + t + '" does not exist');
            const rows = asked.filter(function (iso) { return !(gaps[t] || []).includes(iso) && iso >= '2026-12-15'; })
              .map(function (iso) { return { d: iso, n: isSum ? 9 : 5 }; });
            let first = true;
            return { next: function () { const r = first; first = false; return r; },
                     getString: function () { return JSON.stringify(rows); }, close: function () {} };
          }, close: function () {} };
      },
      close: function () {},
    };
  };
}

function publish(target, stubs, opts) {
  return withStubs(Object.assign({ getReachableNeonConn_: neonConn() }, stubs || {}), function () {
    return plain(h.call('historyStatusPublish_', target, 'test', opts));
  });
}
function tabRows(target) {
  const sh = target.getSheetByName('History Status');
  const grid = sh.getDataRange().getDisplayValues();
  const head = grid[1];
  const byIso = {};
  grid.slice(2).forEach(function (r) {
    const o = {};
    head.forEach(function (name, i) { o[name] = r[i]; });
    byIso[r[0]] = o;
  });
  return { sheet: sh, grid: grid, byIso: byIso };
}

test('HST-1: the tab holds a row per date with what it has, what it is owed and the next action', function () {
  h.state.props = { NEON_HOST: 'x' };
  const target = workbooks();
  const built = publish(target, { getReachableNeonConn_: neonConn({ dqe_history: ['2026-12-15'] }) });
  const t = tabRows(target);
  assert.deepEqual(Array.from(t.grid[1]), Array.from(h.ctx.HISTORY_STATUS_HEADERS_));
  assert.equal(t.grid.length, 2 + 30, 'yesterday back 30 days; today is not a row');
  assert.equal(t.grid[2][0], '2026-12-17', 'newest first');
  // FWO-3: the same judgement as DATA, for "Finish what is owed" -- only dates
  // owed something, each with what the run may do for it.
  const gapDate = built.dates.filter(function (d) { return d.iso === '2026-12-15'; })[0];
  assert.deepEqual(gapDate.owed, ['neon:dqe_history']);
  assert.equal(gapDate.route, 'whole', 'a Neon table the sheet can refill');
  assert.equal(gapDate.needs, 'you');
  assert.equal(built.dates.filter(function (d) { return d.iso === '2026-12-17'; }).length, 0, 'a whole date is not in the list');
  assert.equal(built.dates.length, t.grid.slice(2).filter(function (r) { return r[t.grid[1].indexOf('Owed')] !== ''; }).length,
    'one entry per row that owes something');

  const whole = t.byIso['2026-12-17'];
  assert.equal(whole['Call_Legs tab'], 'held');
  assert.equal(whole.DQE, 'yes');
  assert.equal(whole.dqe_history, '5');
  assert.equal(whole.Rules, 'v' + LEDGER_CUR + ' (2 outputs)');
  assert.equal(whole.Owed, '');
  assert.equal(whole.Needs, '');

  const noDqe = t.byIso['2026-12-16'];
  assert.equal(noDqe.DQE, '—');
  assert.equal(noDqe.Owed, 'sheet:DQE');
  assert.equal(noDqe.Needs, 'you');
  assert.match(noDqe['Next action'], /Make a date whole… \(2026-12-16\)/);

  const neonGap = t.byIso['2026-12-15'];
  assert.equal(neonGap['Call_Legs tab'], '—');
  assert.equal(neonGap.dqe_history, '0');
  assert.equal(neonGap.Owed, 'neon:dqe_history');
  assert.match(neonGap['Next action'], /no tab is needed/);

  const empty = t.byIso['2026-12-14'];
  assert.equal(empty.QCD, '—');
  assert.equal(empty.Owed, '', 'a date nothing holds and no tab exists for is not owed here');

  assert.equal(built.owedYou, 2);
  assert.equal(t.grid[0][0], 'Published');
  assert.equal(t.grid[0][3], 'checked');
  assert.equal(t.grid[0][5], '2');
});

test('HST-1: every cell is plain text and the grid is trimmed to what it holds (#62)', function () {
  h.state.props = { NEON_HOST: 'x' };
  const target = workbooks();
  // A wider, longer leftover tab: the publish must shrink it, not write into it.
  const wide = [];
  for (let r = 0; r < 60; r++) { wide.push(new Array(30).fill('old')); }
  target.insertSheet('History Status');
  const pre = target.getSheetByName('History Status');
  pre.insertColumnsAfter(pre.getMaxColumns(), 30 - pre.getMaxColumns());
  pre.getRange(1, 1, 60, 30).setValues(wide);
  publish(target);
  const sh = target.getSheetByName('History Status');
  const width = h.ctx.HISTORY_STATUS_HEADERS_.length;
  assert.equal(sh.getMaxColumns(), width);
  assert.equal(sh.getMaxRows(), 32);
  assert.ok(!sh.getDataRange().getDisplayValues().some(function (r) { return r.includes('old'); }));
  const fmt = sh._numberFormats[sh._numberFormats.length - 1];
  assert.equal(fmt.format, '@', 'an ISO date string coerces to a Date otherwise');
  assert.deepEqual([fmt.startRow, fmt.startCol, fmt.numRows, fmt.numCols], [1, 1, 32, width]);
});

test('HST-1 / FO-262-2: a held bulk Neon copy, a failed bulk date and a parked import each show as needing a person', function () {
  h.state.props = { NEON_HOST: 'x', BULK_HOLD_NEON: 'true',
    BULK_NEON_PENDING: JSON.stringify({ dates: ['2026-12-17'], failed: { '2026-11-02': 'inbound: boom' }, results: [],
                                        unreachableRuns: 0, queuedAt: new Date().toISOString(), emailed: 0 }),
    BULK_FAILED_DATES: JSON.stringify({ '2026-12-10': { at: new Date(2026, 11, 12).toISOString(), why: 'failed: boom' } }),
    PENDING_IMPORT_FAILURES: JSON.stringify({ '2026-12-16': { n: 3, at: 'x', err: 'header only' } }) };
  const target = workbooks();
  publish(target);
  const t = tabRows(target);
  assert.equal(t.byIso['2026-12-17']['On a list'], 'bulk-neon(held)');
  assert.equal(t.byIso['2026-12-17'].Needs, 'you');
  assert.match(t.byIso['2026-12-17']['Next action'], /Finish Neon copy for the last bulk run/);
  assert.ok(t.byIso['2026-11-02'], 'a listed date outside the window still gets a row');
  assert.equal(t.byIso['2026-11-02']['On a list'], 'bulk-neon(failed)');
  assert.equal(t.byIso['2026-12-10']['On a list'], 'bulk-failed');
  assert.match(t.byIso['2026-12-10']['Next action'], /Manual Export/);
  assert.match(t.byIso['2026-12-16'].Owed, /^list:import-parked; sheet:DQE$/);
  assert.match(t.byIso['2026-12-16']['Next action'], /Fix or re-upload Call_Legs_2026-12-16/);
});

test('HST-1: with the hold off the same queue is clearing on its own -- until it has plainly stalled', function () {
  const state = function (queuedAt, runs) {
    return JSON.stringify({ dates: ['2026-12-17'], failed: {}, results: [], unreachableRuns: runs || 0, queuedAt: queuedAt, emailed: 0 });
  };
  h.state.props = { NEON_HOST: 'x', BULK_NEON_PENDING: state(new Date().toISOString()) };
  let target = workbooks();
  publish(target);
  assert.equal(tabRows(target).byIso['2026-12-17'].Needs, 'auto');
  h.state.props.BULK_NEON_PENDING = state(new Date(Date.now() - 7 * 3600 * 1000).toISOString());
  target = workbooks();
  publish(target);
  assert.equal(tabRows(target).byIso['2026-12-17']['On a list'], 'bulk-neon(stalled)');
  assert.equal(tabRows(target).byIso['2026-12-17'].Needs, 'you');
  h.state.props.BULK_NEON_PENDING = state(new Date().toISOString(), h.ctx.BULK_NEON_MAX_UNREACHABLE_);
  target = workbooks();
  publish(target);
  assert.equal(tabRows(target).byIso['2026-12-17']['On a list'], 'bulk-neon(stalled)', 'the pass gave up on an unreachable Neon');
});

test('HST-1: the bulk queue, Pending Archive, the mirror queue and the export tabs are each read from their own source', function () {
  h.state.props = { NEON_HOST: 'x', bulkQueue: JSON.stringify(['2026-12-08', '2026-12-09', '2026-12-10']), bulkIndex: '2' };
  const target = workbooks({
    pendingArchive: [['12/08/2026', 'CDR', 'x'], ['12/08/2026', 'QCD', 'x'], ['12/09/2026', 'CDR', 'x']],
    mirrorQueue: [['Enqueued At', 'Call Date', 'Source', 'Attempts'], [new Date(), '2026-12-11', 'processIntegratedHistory', 0]],
    health: [[new Date(2026, 11, 18, 5, 0), 'outboundExport', 'success', 2, '',
              '2 replaced, 0 pruned; 1 older changed date(s) still to export: 2026-12-03']],
  });
  publish(target);
  const t = tabRows(target);
  assert.equal(t.byIso['2026-12-10']['On a list'], 'bulk-queue', 'not yet processed');
  assert.match(t.byIso['2026-12-10']['Next action'], /Resume Bulk Processing/);
  assert.equal(t.byIso['2026-12-08']['On a list'], 'pending-archive', 'processed, waiting for the run\'s archive');
  assert.match(t.byIso['2026-12-09']['Next action'], /it finishes the archive/);
  assert.equal(t.byIso['2026-12-11']['On a list'], 'mirror-queue');
  assert.equal(t.byIso['2026-12-11'].Needs, 'auto');
  assert.equal(t.byIso['2026-12-03']['On a list'], 'outbound-export');
  assert.equal(t.byIso['2026-12-03'].Needs, 'auto');
});

test('HST-1: with Neon unreachable the seven columns read "?" and no Neon gap is judged', function () {
  h.state.props = { NEON_HOST: 'x' };
  const target = workbooks();
  const built = publish(target, { getReachableNeonConn_: function () { return null; } });
  const t = tabRows(target);
  assert.equal(t.byIso['2026-12-15'].dqe_history, '?');
  assert.equal(t.byIso['2026-12-15'].Owed, '');
  assert.equal(t.grid[0][3], 'not checked (unreachable)');
  assert.equal(built.owedYou, 1, 'the missing DQE sheet is still named');
  h.state.props = {};
  const off = workbooks();
  publish(off, { getReachableNeonConn_: function () { throw new Error('must not connect when unconfigured'); } });
  assert.equal(tabRows(off).byIso['2026-12-17'].dqe_history, 'n/a');
  assert.equal(tabRows(off).grid[0][3], 'not checked (not configured)');
});

test('HST-1: a table that cannot be counted reads "?" for that table alone; opts.neon:false never connects', function () {
  h.state.props = { NEON_HOST: 'x' };
  const target = workbooks();
  publish(target, { getReachableNeonConn_: neonConn({ direct_calls: 'throw' }) });
  const row = tabRows(target).byIso['2026-12-17'];
  assert.equal(row.direct_calls, '?');
  assert.equal(row.inbound_calls, '5');
  assert.equal(row.Owed, '');
  const t2 = workbooks();
  publish(t2, { getReachableNeonConn_: function () { throw new Error('must not connect'); } }, { neon: false });
  assert.equal(tabRows(t2).grid[0][3], 'not checked (not checked)');
});

test('HST-1: an unreadable pending list is SAID, not read as empty', function () {
  h.state.props = { NEON_HOST: 'x', BULK_NEON_PENDING: '{not json' };
  const target = workbooks();
  const built = publish(target);
  assert.equal(built.meta.notes.length, 1);
  assert.match(built.meta.notes[0], /the bulk Neon copy queue could not be read/);
  const meta = tabRows(target).grid[0];
  assert.equal(meta[meta.indexOf('Not read') + 1], built.meta.notes[0]);
});

test('HST-1: a failed bulk date leaves the list once a newer DQE build is on record for it', function () {
  const failedAt = new Date(2026, 11, 12, 10, 0);
  h.state.props = { NEON_HOST: 'x',
    BULK_FAILED_DATES: JSON.stringify({ '2026-12-10': { at: failedAt.toISOString(), why: 'failed: boom' } }) };
  let target = workbooks({ health: [[new Date(2026, 11, 12, 9, 0), 'bulkBackfill:DQE', 'success', 20, '', TAGS['2026-12-10']]] });
  publish(target);
  assert.equal(tabRows(target).byIso['2026-12-10']['On a list'], 'bulk-failed', 'a success BEFORE the failure does not clear it');
  target = workbooks({ health: [[new Date(2026, 11, 13, 9, 0), 'processIntegratedHistory:DQE', 'success', 20, '', TAGS['2026-12-10']]] });
  publish(target);
  assert.equal(tabRows(target).byIso['2026-12-10']['On a list'], '');
  assert.equal(h.state.props.BULK_FAILED_DATES, undefined);
});

test('HST-1: the publish never throws into the path it rides on', function () {
  h.state.props = { NEON_HOST: 'x' };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Raw Data': [['h']] } });
  const out = withStubs({ historyStatusBuild_: function () { throw new Error('boom'); } }, function () {
    return h.call('historyStatusPublishSafe_', 'daily import', workbooks());
  });
  assert.equal(out, null);
});

test('HST-1: the menu run publishes under the script lock, says what it found, and changes nothing when busy', function () {
  h.state.props = { NEON_HOST: 'x' };
  const target = workbooks();
  const alerts = [];
  const realUi = h.ctx.SpreadsheetApp.getUi;
  const realOpen = h.ctx.SpreadsheetApp.openById;
  h.ctx.SpreadsheetApp.getUi = function () {
    return { ButtonSet: { OK: 'OK' }, alert: function (title, msg) { alerts.push([title, msg]); } };
  };
  h.ctx.SpreadsheetApp.openById = function () { return target; };
  try {
    h.state.lockBusy = true;
    assert.equal(withStubs({ getReachableNeonConn_: neonConn() }, function () { return h.call('refreshHistoryStatus'); }), null);
    assert.equal(target.getSheetByName('History Status'), null, 'a busy lock writes nothing');
    assert.match(alerts[0][0], /Busy/);
    h.state.lockBusy = false;
    const built = withStubs({ getReachableNeonConn_: neonConn() }, function () { return plain(h.call('refreshHistoryStatus')); });
    assert.equal(built.owedYou, 1);
    assert.equal(h.state.lockHeld, false, 'released');
    assert.equal(alerts[1][0], 'History Status refreshed');
    assert.match(alerts[1][1], /1 date\(s\) need you/);
    assert.match(alerts[1][1], /Neon: checked/);
    assert.equal(tabRows(target).grid[0][target.getSheetByName('History Status').getDataRange().getDisplayValues()[0].indexOf('By') + 1], 'menu');
  } finally {
    h.state.lockBusy = false;
    h.ctx.SpreadsheetApp.getUi = realUi;
    h.ctx.SpreadsheetApp.openById = realOpen;
  }
});

test('HST-1: the Neon read is metered under its own label (EG-1)', function () {
  h.state.props = { NEON_HOST: 'x' };
  const seen = [];
  const target = workbooks();
  publish(target, { cdrNoteEgress_: function (bytes, label) { seen.push([bytes, label]); } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][1], 'ledger:history-status');
  assert.ok(seen[0][0] > 0);
});

// ── the two projects agree ──────────────────────────────────────────────────

test('HST-1: the status view and "Make a date whole" name the same sheets and Neon tables', function () {
  assert.deepEqual(plain(h.ctx.HISTORY_STATUS_SHEETS_).map(function (s) { return [s[1], s[2]]; }), plain(h.ctx.DATE_WHOLE_SHEETS_));
  assert.deepEqual(plain(h.ctx.HISTORY_STATUS_NEON_), plain(h.ctx.DATE_WHOLE_NEON_TABLES_));
});

test('HST-1: the dashboard reads the tab cdr-import writes -- name, format and column names', function () {
  assert.equal(dash.ctx.HEALTH_HISTORY_STATUS_SHEET_, h.ctx.HISTORY_STATUS_SHEET_);
  assert.equal(dash.ctx.HEALTH_HISTORY_STATUS_FORMAT_, h.ctx.HISTORY_STATUS_FORMAT_);
  ['Date', 'Owed', 'Needs', 'Next action'].forEach(function (name) {
    assert.ok(plain(h.ctx.HISTORY_STATUS_HEADERS_).includes(name), name + ' is a column the Health row reads by name');
  });
  const meta = plain(h.call('hsMetaRow_', { published: 'p', neon: 'checked', owedYou: 0, owedAuto: 0, notShown: 0, notes: [] }, 's'));
  ['Published', 'Neon', 'Dates not shown', 'Format', 'By', 'Not read'].forEach(function (k) {
    assert.ok(meta.indexOf(k) % 2 === 0, k + ' is a meta KEY (even position) the Health row reads');
  });
});

// ── the Health row ──────────────────────────────────────────────────────────

function verdictFor(props, stubs, wbOpts, today) {
  h.state.props = props;
  const target = workbooks(wbOpts);
  publish(target, stubs);
  const grid = target.getSheetByName('History Status').getDataRange().getDisplayValues();
  // The tab is stamped with the real clock, so "today" for the verdict is the
  // day it was published unless the test says otherwise (a fixed date made
  // these tests fail on any day but the one they were written on).
  const publishedIso = dash.ctx.Utilities.formatDate(new Date(), 'America/Chicago', 'yyyy-MM-dd');
  return plain(dash.call('healthHistoryOwedVerdict_', grid, today || publishedIso));
}

test('HST-1: the Health row names the dates that need a person and what to run', function () {
  const v = verdictFor({ NEON_HOST: 'x' });
  assert.equal(v.status, 'warn');
  assert.match(v.value, /^1 date\(s\) need action — 2026-12-16 \(sheet:DQE\)/);
  assert.match(v.hint, /2026-12-16: CDR Tools → Make a date whole/);
  assert.match(v.hint, /Operator State #105/);
});

test('HST-1: nothing waiting on a person is OK, and says what is clearing on its own', function () {
  const whole = { health: [[new Date(2026, 11, 17, 8, 0), 'processIntegratedHistory:DQE', 'success', 0, '', TAGS['2026-12-16']]] };
  let v = verdictFor({ NEON_HOST: 'x' }, null, whole);
  assert.equal(v.status, 'ok');
  assert.match(v.value, /^nothing waiting on a person across 30 date\(s\)$/);
  v = verdictFor({ NEON_HOST: 'x', BULK_NEON_PENDING: JSON.stringify({ dates: ['2026-12-17'], failed: {}, results: [],
    unreachableRuns: 0, queuedAt: new Date().toISOString(), emailed: 0 }) }, null, whole);
  assert.equal(v.status, 'ok');
  assert.match(v.value, /1 clearing on their own/);
  v = verdictFor({ NEON_HOST: 'x' }, { getReachableNeonConn_: function () { return null; } }, whole);
  assert.equal(v.status, 'ok');
  assert.match(v.value, /Neon not checked/);
  assert.match(v.hint, /no Neon gap is judged/);
});

test('HST-1: a tab nobody has republished, an unknown layout and an unread list each warn', function () {
  const whole = { health: [[new Date(2026, 11, 17, 8, 0), 'processIntegratedHistory:DQE', 'success', 0, '', TAGS['2026-12-16']]] };
  const publishedIso = dash.ctx.Utilities.formatDate(new Date(), 'America/Chicago', 'yyyy-MM-dd');
  const later = new Date(Date.parse(publishedIso + 'T12:00:00Z') + 5 * 86400000).toISOString().slice(0, 10);
  let v = verdictFor({ NEON_HOST: 'x' }, null, whole, later);
  assert.equal(v.status, 'warn');
  assert.match(v.value, /^last published 5 days ago/);
  assert.match(v.hint, /Operator State #43/);

  v = verdictFor({ NEON_HOST: 'x', BULK_NEON_PENDING: '{not json' }, null, whole, publishedIso);
  assert.equal(v.status, 'warn');
  assert.equal(v.value, 'a pending list could not be read');

  const grid = [['Published', '2026-12-18 02:00:00', 'Format', '99'], ['Date', 'Owed', 'Needs', 'Next action']];
  assert.match(plain(dash.call('healthHistoryOwedVerdict_', grid, TODAY)).value, /layout not recognised \(format 99\)/);
  assert.match(plain(dash.call('healthHistoryOwedVerdict_', [['Published', 'x', 'Format', '1'], ['Date', 'Owed']], TODAY)).value,
    /a column is missing/);
  assert.equal(plain(dash.call('healthHistoryOwedVerdict_', [], TODAY)).value, 'tab is empty');
});

test('HST-1: with no tab the Health row is muted, not a warning (the push has not run yet)', function () {
  dash.state.props = { SPREADSHEET_ID: 'x' };
  dash.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Pipeline Health': [['Timestamp']] } });
  const rows = [];
  dash.call('healthHistoryOwedRow_', function (section, key, label, status, value) {
    rows.push({ section: section, key: key, status: status, value: value });
  });
  assert.deepEqual(plain(rows), [{ section: 'pipeline', key: 'history-owed', status: 'muted', value: 'not published yet' }]);
});
