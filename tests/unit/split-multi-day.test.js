'use strict';

// SPL-1 (owner 2026-12-02): split ONE sheet holding several days of the 8x8
// call-legs export into the daily `Call_Legs_<date>` tabs the import and the
// bulk path read, then queue Bulk Export; and remove the split tabs once the
// build ledger (ST3) shows them rebuilt.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import',
  files: ['autoImport.js', 'importBulkCSVsFromDrive.js', 'DeleteOldSheets.js', 'buildDQEHistoricalData.js', 'splitMultiDay.js'] });
const plain = (v) => JSON.parse(JSON.stringify(v));

const HEADER = ['CALL_ID', 'LEG_ID', 'START_TIME'].concat(new Array(41).fill('H'));
// One leg: col A call id, B leg id, C start, F direction, X missed / Z answered.
function leg(callId, legId, start, answered) {
  const r = new Array(44).fill('');
  r[0] = callId; r[1] = String(legId); r[2] = start; r[5] = 'Incoming';
  r[6] = '0:01:00';
  if (answered) r[25] = 'Answered'; else r[23] = 'Missed';
  return r;
}
// n calls on a date (M/D/YYYY), one answered leg each, ids prefixed by tag.
function day(mdy, n, tag) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(leg(tag + i, 1, mdy + ' 9:' + String(i % 60).padStart(2, '0') + ':00', i % 3 !== 0));
  return out;
}

// ── the pure pieces ─────────────────────────────────────────────────────────
test('SPL-1 plan: each call goes to its EARLIEST leg\'s date; undated rows are counted; blank rows skipped', function () {
  const grid = [HEADER,
    leg('A1', 2, '12/01/2026 0:02:00', true),        // listed FIRST, but after midnight: the call stays on Nov 30
    leg('A1', 1, '11/30/2026 23:58:00', true),
    leg('B1', 1, '12/01/2026 9:00:00', false),
    leg('', 1, '12/01/2026 10:00:00', true),          // no call id: its own date
    leg('C1', 1, '', true),                           // no date, no dated call: left out
    new Array(44).fill(''),                           // blank row: skipped
  ];
  const p = plain(h.fn('splitPlan_')(grid));
  assert.deepEqual(p.days.map((d) => [d.iso, d.legs, d.calls]), [['2026-11-30', 2, 1], ['2026-12-01', 2, 1]]);
  assert.equal(p.undated, 1);
  assert.equal(p.days[0].rows[0][2], '12/01/2026 0:02:00', 'the after-midnight leg rides with its call');
});

test('SPL-1 short days: only a WEEKDAY at either END under half the median weekday is held back', function () {
  const d = (iso, calls) => ({ iso: iso, calls: calls });
  const week = [d('2026-09-07', 100), d('2026-09-08', 110), d('2026-09-09', 30), d('2026-09-10', 105), d('2026-09-11', 20), d('2026-09-12', 5)];
  const flags = plain(h.fn('splitShortDays_')(week));
  assert.deepEqual(Object.keys(flags), [], 'Saturday is the end day here, and weekends are small by nature');
  const cut = [d('2026-09-07', 100), d('2026-09-08', 110), d('2026-09-09', 30), d('2026-09-10', 105), d('2026-09-11', 20)];
  const f2 = plain(h.fn('splitShortDays_')(cut));
  assert.deepEqual(Object.keys(f2), ['2026-09-11'], 'a cut-short Friday at the end; mid-week Wednesday is never judged');
  assert.match(f2['2026-09-11'], /20 calls against a typical weekday's 100/);
  assert.deepEqual(plain(h.fn('splitShortDays_')([d('2026-09-07', 100), d('2026-09-08', 5)])), {}, 'fewer than three weekdays: no judgement');
});

test('SPL-1 cell values: numbers keep their value, everything else its displayed text', function () {
  const g = plain(h.fn('splitMergeGrid_')([[1762242202191, new Date(0), undefined]], [['1.76224E+12', '12/01/2026 9:00:00', '']]));
  assert.deepEqual(g, [[1762242202191, '12/01/2026 9:00:00', '']]);
});

test('SPL-1 compare: identical, a differing cell, and legs missing or extra', function () {
  const rows = [leg('A1', 1, '12/01/2026 9:00:00', true), leg('A2', 1, '12/01/2026 9:05:00', false)];
  const cmp = (tabRows) => plain(h.fn('splitCompareDay_')(rows, [HEADER].concat(tabRows)));
  assert.deepEqual(cmp(rows.map((r) => r.slice())), { splitLegs: 2, tabLegs: 2, missing: 0, extra: 0, differing: 0, sample: '' });
  const changed = rows.map((r) => r.slice()); changed[1][6] = '0:02:00';
  const c = cmp(changed);
  assert.equal(c.differing, 1);
  assert.match(c.sample, /call A2\|1, column 7: "0:02:00" in the tab, "0:01:00" in the split/);
  const other = cmp([rows[0].slice(), leg('Z9', 1, '12/01/2026 11:00:00', true)]);
  assert.deepEqual([other.missing, other.extra], [1, 1]);
});

test('SPL-1 cleanup rule: removed only after a DQE ledger row LATER than the split', function () {
  const created = { 'Call_Legs_2026-09-08': Date.parse('2026-12-02T10:00:00Z'), 'Call_Legs_2026-09-09': Date.parse('2026-12-02T10:00:00Z'),
    'Call_Legs_2026-09-10': Date.parse('2026-12-02T10:00:00Z'), 'Odd name': 1 };
  const res = plain(h.fn('splitTabsRebuilt_')(created, [
    ['2026-09-08', 'DQE', '2026-12-02T11:00:00Z'],     // rebuilt after the split
    ['2026-09-09', 'DQE', '2026-11-01T11:00:00Z'],     // an OLD build -- not this rebuild
    ['2026-09-10', 'Direct', '2026-12-02T11:00:00Z'],  // Direct alone is not proof
  ]));
  assert.deepEqual(res.remove, ['Call_Legs_2026-09-08']);
  assert.deepEqual(res.keep.map((k) => k.name), ['Call_Legs_2026-09-09', 'Call_Legs_2026-09-10', 'Odd name']);
});

// ── the menu flow ───────────────────────────────────────────────────────────
function scriptedUi(answers) {
  const seen = [];
  const ui = {
    ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO' }, Button: { OK: 'OK', YES: 'YES', NO: 'NO' },
    prompt: function (title, msg) {
      seen.push({ kind: 'prompt', title: title, msg: msg || '' });
      const a = answers.shift();
      return { getSelectedButton: () => (a === null ? 'CANCEL' : 'OK'), getResponseText: () => (a || '') };
    },
    alert: function (title, msg, buttons) {
      seen.push({ kind: 'alert', title: title, msg: msg || '' });
      return buttons === 'YES_NO' ? (answers.shift() || 'NO') : 'OK';
    },
  };
  return { ui: ui, seen: seen };
}
function run(fn, ss, answers, extra) {
  const u = scriptedUi(answers);
  const saved = { SpreadsheetApp: h.ctx.SpreadsheetApp, processBulkQueue: h.ctx.processBulkQueue };
  const bulk = [];
  h.ctx.SpreadsheetApp = Object.assign({}, saved.SpreadsheetApp, {
    getUi: () => u.ui, getActiveSpreadsheet: () => ss,
    openById: (id) => (extra && extra[id]) || ss,
  });
  h.ctx.processBulkQueue = function () { bulk.push(JSON.parse(h.state.props.bulkQueue)); };
  try { h.call(fn); } finally { Object.keys(saved).forEach((k) => { h.ctx[k] = saved[k]; }); }
  return { seen: u.seen, bulk: bulk, last: u.seen[u.seen.length - 1] };
}
// Mon Sep 7 .. Fri Sep 11 2026; Friday cut short.
function weekGrid(fridayCalls) {
  return [HEADER].concat(day('09/07/2026', 30, 'M'), day('09/08/2026', 30, 'T'), day('09/09/2026', 30, 'W'),
    day('09/10/2026', 30, 'R'), day('09/11/2026', fridayCalls, 'F'));
}

test('SPL-1 flow: writes each day, holds a cut-short end day back, compares a day that already has a tab, holds and records the tabs, queues Bulk Export', function () {
  const grid = weekGrid(5);
  const existingTue = [HEADER].concat(day('09/08/2026', 30, 'T'));
  const ss = makeFakeSpreadsheet({ sheets: { Week: grid, 'Call_Legs_2026-09-08': existingTue } });
  h.state.props = {};
  const r = run('splitMultiDaySheet', ss, ['', 'Week', '', 'YES']);
  const summary = r.seen.filter((s) => s.kind === 'prompt')[2].msg;
  assert.match(summary, /Mon 2026-09-07: 30 legs, 30 calls -- write/);
  assert.match(summary, /Tue 2026-09-08: .*tab exists, not written; compared: IDENTICAL/);
  assert.match(summary, /Fri 2026-09-11: .*HELD BACK: 5 calls against a typical weekday's 30/);
  const tabs = ['2026-09-07', '2026-09-09', '2026-09-10'].map((d) => 'Call_Legs_' + d);
  tabs.forEach((n) => {
    const sh = ss._sheet(n);
    assert.ok(sh, n + ' written');
    assert.equal(sh._data.length, 31, 'header + its 30 legs');
    assert.equal(String(sh._data[0][0]), 'CALL_ID');
  });
  assert.equal(ss._sheet('Call_Legs_2026-09-11'), null, 'the held-back day was not written');
  assert.equal(ss._sheet('Call_Legs_2026-09-08')._data.length, 31, 'the existing tab is untouched');
  const holds = JSON.parse(h.state.props.RETENTION_HOLD);
  tabs.forEach((n) => assert.ok(holds[n] - Date.now() > 29 * 86400000, n + ' held about 30 days'));
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.SPLIT_TABS_CREATED)).sort(), tabs);
  assert.deepEqual(r.bulk, [['2026-09-07', '2026-09-09', '2026-09-10']], 'Bulk Export queued for exactly the written dates');
});

test('SPL-1 flow: a held-back day is written when its date is typed in', function () {
  const ss = makeFakeSpreadsheet({ sheets: { Week: weekGrid(5) } });
  h.state.props = {};
  run('splitMultiDaySheet', ss, ['', 'Week', '2026-09-11', 'NO']);
  assert.ok(ss._sheet('Call_Legs_2026-09-11'), 'typed in, so written');
  assert.equal(h.state.props.bulkQueue, undefined, 'NO leaves the queue alone');
});

test('SPL-1 flow: refuses a sheet whose columns moved, and never overwrites a queue in progress', function () {
  const bad = weekGrid(30).map((r, i) => (i ? [r[0], r[1], 'not a date'].concat(r.slice(3)) : r));
  const ss = makeFakeSpreadsheet({ sheets: { Week: bad } });
  h.state.props = {};
  const r = run('splitMultiDaySheet', ss, ['', 'Week']);
  assert.match(r.last.title, /columns do not look like/);
  assert.equal(ss.getSheets().length, 1, 'nothing written');

  const ss2 = makeFakeSpreadsheet({ sheets: { Week: weekGrid(30) } });
  h.state.props = { bulkQueue: JSON.stringify(['2026-01-05', '2026-01-06']), bulkIndex: '1' };
  const r2 = run('splitMultiDaySheet', ss2, ['', 'Week', '']);
  assert.match(r2.last.msg, /still in progress \(1 of 2 done\), so these dates were NOT queued/);
  assert.deepEqual(JSON.parse(h.state.props.bulkQueue), ['2026-01-05', '2026-01-06']);
  assert.equal(r2.bulk.length, 0);
});

test('SPL-1 flow: a sheet in ANOTHER spreadsheet is read through its link', function () {
  const scratch = makeFakeSpreadsheet({ id: 'scratch-1234567890123456', sheets: { Raw: weekGrid(30) } });
  const ss = makeFakeSpreadsheet({ sheets: {} });
  h.state.props = {};
  run('splitMultiDaySheet', ss, ['https://docs.google.com/spreadsheets/d/scratch-1234567890123456/edit', 'Raw', '', 'NO'],
    { 'scratch-1234567890123456': scratch });
  assert.ok(ss._sheet('Call_Legs_2026-09-07') && ss._sheet('Call_Legs_2026-09-11'));
  assert.equal(scratch.getSheets().length, 1, 'the scratch spreadsheet is only read');
});

// ── SPL-2: a write that times out part-way, and the resume ──────────────────
// Owner report 2026-12-04: a ten-day split died on its second day with
// "Service Spreadsheets timed out", the first day's tab neither held nor
// recorded. Makes the Nth new tab's row write throw that error.
function failNthWrite(ss, n) {
  const orig = ss.insertSheet.bind(ss);
  let calls = 0;
  ss.insertSheet = function (name) {
    const sh = orig(name);
    if (++calls === n) {
      sh.getRange = function () {
        return { setValues: function () { throw new Error('Service Spreadsheets timed out while accessing document with id x.'); } };
      };
    }
    return sh;
  };
}

test('SPL-2: a failed write stops the run, the tabs already written are held and recorded, and Bulk Export is not offered', function () {
  const ss = makeFakeSpreadsheet({ sheets: { Week: weekGrid(30) } });
  failNthWrite(ss, 2);
  h.state.props = {};
  const r = run('splitMultiDaySheet', ss, ['', 'Week', '']);
  assert.equal(r.last.title, 'Split stopped early');
  assert.match(r.last.msg, /Wrote 1 daily tab\(s\); 1 failed: Call_Legs_2026-09-08: failed: Service Spreadsheets timed out.*\(the new tab was removed; re-run to retry\)/);
  assert.match(r.last.msg, /3 day\(s\) not attempted: 2026-09-09, 2026-09-10, 2026-09-11/);
  assert.ok(ss._sheet('Call_Legs_2026-09-07'), 'the first day stands');
  ['2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11'].forEach((d) => assert.equal(ss._sheet('Call_Legs_' + d), null, d));
  const holds = JSON.parse(h.state.props.RETENTION_HOLD);
  assert.ok(holds['Call_Legs_2026-09-07'] - Date.now() > 29 * 86400000, 'the written tab is held');
  assert.ok(JSON.parse(h.state.props.SPLIT_TABS_CREATED)['Call_Legs_2026-09-07'], 'and recorded');
  assert.equal(r.bulk.length, 0, 'no Bulk Export offered');
  assert.equal(h.state.props.bulkQueue, undefined);

  // The re-run resumes: the complete tab is left alone and joins the offer.
  const r2 = run('splitMultiDaySheet', ss, ['', 'Week', '', 'YES']);
  const summary = r2.seen.filter((x) => x.kind === 'prompt')[2].msg;
  assert.match(summary, /Mon 2026-09-07: .*written by an earlier split run, complete/);
  assert.match(summary, /Tue 2026-09-08: .*-- write/);
  ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11'].forEach((d) =>
    assert.equal(ss._sheet('Call_Legs_' + d)._data.length, 31, d + ' complete'));
  assert.match(r2.seen.find((x) => x.kind === 'alert' && /Queue Bulk Export/.test(x.msg)).msg,
    /these 5 date\(s\) now\? \(1 of them written by an earlier split run\.\)/);
  assert.deepEqual(r2.bulk, [['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11']]);
});

test('SPL-2: a tab the split wrote only PART-way is rewritten; a part-filled tab it did not write is only compared', function () {
  const grid = weekGrid(30);
  const monPart = [HEADER].concat(day('09/07/2026', 30, 'M').slice(0, 10));
  const tuePart = [HEADER].concat(day('09/08/2026', 30, 'T').slice(0, 20));
  const ss = makeFakeSpreadsheet({ sheets: { Week: grid, 'Call_Legs_2026-09-07': monPart, 'Call_Legs_2026-09-08': tuePart } });
  h.state.props = { SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-07': Date.now() - 3600000 }) };
  const r = run('splitMultiDaySheet', ss, ['', 'Week', '', 'NO']);
  const summary = r.seen.filter((x) => x.kind === 'prompt')[2].msg;
  assert.match(summary, /Mon 2026-09-07: .*written only PART-WAY by an earlier split run \(10 of 30 legs\) -- rewrite/);
  assert.match(summary, /Tue 2026-09-08: .*tab exists, not written; compared: 10 legs missing from the tab/);
  assert.equal(ss._sheet('Call_Legs_2026-09-07')._data.length, 31, 'the split\'s own part-written tab is rewritten whole');
  assert.equal(ss._sheet('Call_Legs_2026-09-08')._data.length, 21, 'a tab the split did not write is never touched');
});

test('SPL-2: rows go in blocks with a flush after each; the time budget stops the run after the first day', function () {
  const ss = makeFakeSpreadsheet({ sheets: { Week: weekGrid(30) } });
  h.state.props = {};
  const saved = { chunk: h.ctx.CALL_LEGS_WRITE_CHUNK_ROWS_, flush: h.ctx.SpreadsheetApp.flush, budget: h.ctx.bulkTimeLimitMs_ };
  let flushes = 0;
  h.ctx.CALL_LEGS_WRITE_CHUNK_ROWS_ = 7;
  h.ctx.SpreadsheetApp.flush = function () { flushes++; };
  try {
    run('splitMultiDaySheet', ss, ['', 'Week', '', 'NO']);
    assert.equal(flushes, 5 * 5, 'five days, 31 rows each in blocks of 7');
    ['2026-09-07', '2026-09-11'].forEach((d) => {
      const data = ss._sheet('Call_Legs_' + d)._data;
      assert.equal(data.length, 31);
      assert.equal(String(data[30][0]).charAt(0), d === '2026-09-07' ? 'M' : 'F', 'the last block landed');
    });

    const ss2 = makeFakeSpreadsheet({ sheets: { Week: weekGrid(30) } });
    h.state.props = {};
    h.ctx.bulkTimeLimitMs_ = function () { return -1; };
    const r = run('splitMultiDaySheet', ss2, ['', 'Week', '']);
    assert.match(r.last.msg, /Stopped because the time budget was reached; 4 day\(s\) not attempted/);
    assert.ok(ss2._sheet('Call_Legs_2026-09-07') && !ss2._sheet('Call_Legs_2026-09-08'), 'one day per run at least');
  } finally {
    h.ctx.CALL_LEGS_WRITE_CHUNK_ROWS_ = saved.chunk;
    h.ctx.SpreadsheetApp.flush = saved.flush;
    h.ctx.bulkTimeLimitMs_ = saved.budget;
  }
});

test('SPL-2: the shared tab write never throws -- a timeout on the lookup is a failed outcome (the CSV importer too)', function () {
  const ss = makeFakeSpreadsheet({ sheets: {} });
  ss.getSheetByName = function () { throw new Error('Service Spreadsheets timed out while accessing document with id x.'); };
  const out = h.call('writeCallLegsTab_', ss, 'Call_Legs_2026-09-07', [HEADER, leg('A1', 1, '09/07/2026 9:00:00', true)]);
  assert.match(out, /^failed: Service Spreadsheets timed out/);
  assert.equal(ss.getSheets().length, 0);
});

test('SPL-1 cleanup: removes the rebuilt split tabs, keeps the rest, and clears their holds', function () {
  const ss = makeFakeSpreadsheet({ sheets: {
    'Call_Legs_2026-09-07': [HEADER], 'Call_Legs_2026-09-09': [HEADER], 'Call_Legs_2026-12-01': [HEADER] } });
  const tgt = makeFakeSpreadsheet({ id: 'tgt', sheets: { 'Build Ledger': [
    ['Date', 'Output', 'Built At', 'Rules Version', 'Rows', 'Build Stamp'],
    ['2026-09-07', 'DQE', new Date(Date.now() + 60000).toISOString(), '1', '40', ''],
  ] } });
  const t0 = Date.now() - 3600000;
  h.state.props = { TARGET_SS_ID: 'tgt',
    SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-07': t0, 'Call_Legs_2026-09-09': t0 }),
    RETENTION_HOLD: JSON.stringify({ 'Call_Legs_2026-09-07': Date.now() + 1e9, 'Call_Legs_2026-09-09': Date.now() + 1e9 }) };
  const r = run('removeRebuiltSplitTabs', ss, ['YES'], { tgt: tgt });
  assert.equal(ss._sheet('Call_Legs_2026-09-07'), null, 'rebuilt -> removed');
  assert.ok(ss._sheet('Call_Legs_2026-09-09'), 'not rebuilt -> kept');
  assert.ok(ss._sheet('Call_Legs_2026-12-01'), 'a tab the split did not write is never touched');
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.SPLIT_TABS_CREATED)), ['Call_Legs_2026-09-09']);
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.RETENTION_HOLD)), ['Call_Legs_2026-09-09']);
  assert.match(r.last.title, /Removed 1 split tab/);
});

// BRS-10 (FO-262-1): the hand-run removal reads the bulk Neon queue STRICTLY,
// as the nightly prune does (BRS-2). The lenient reader answers {} for a queue
// it could not read, so both rebuilt tabs below were deleted -- the only
// source the queued inbound / outbound copy had.
function removeWithBulk(bulk, answers) {
  const ss = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-09-07': [HEADER], 'Call_Legs_2026-09-08': [HEADER] } });
  const built = new Date(Date.now() + 60000).toISOString();
  const tgt = makeFakeSpreadsheet({ id: 'tgt', sheets: { 'Build Ledger': [
    ['Date', 'Output', 'Built At', 'Rules Version', 'Rows', 'Build Stamp'],
    ['2026-09-07', 'DQE', built, '1', '40', ''], ['2026-09-08', 'DQE', built, '1', '40', ''],
  ] } });
  const t0 = Date.now() - 3600000;
  h.state.props = { TARGET_SS_ID: 'tgt',
    SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-07': t0, 'Call_Legs_2026-09-08': t0 }) };
  const prev = h.ctx.bulkNeonPendingDatesStrict_;
  h.ctx.bulkNeonPendingDatesStrict_ = bulk;
  let r;
  try { r = run('removeRebuiltSplitTabs', ss, answers, { tgt: tgt }); } finally {
    if (prev === undefined) delete h.ctx.bulkNeonPendingDatesStrict_; else h.ctx.bulkNeonPendingDatesStrict_ = prev;
  }
  return { r: r, live: ss.getSheets().map((s) => s.getName()).sort() };
}

test('BRS-10 cleanup: a rebuilt tab still queued for the bulk Neon copy is kept; the other is removed', function () {
  const out = removeWithBulk(() => ({ '2026-09-07': true }), ['YES']);
  assert.deepEqual(out.live, ['Call_Legs_2026-09-07']);
  const ask = out.r.seen.filter((s) => /Remove 1 split tab/.test(String(s.title)))[0];
  assert.match(ask.msg, /Call_Legs_2026-09-07: waiting for the bulk run's Neon copy/);
});

test('BRS-10 cleanup: a bulk Neon queue that cannot be read removes NOTHING and says so before any question', function () {
  const out = removeWithBulk(() => { throw new Error('the bulk Neon queue (BULK_NEON_PENDING) could not be read: part of it is missing'); }, ['YES']);
  assert.deepEqual(out.live, ['Call_Legs_2026-09-07', 'Call_Legs_2026-09-08'], 'no proof, no delete');
  assert.equal(out.r.seen.length, 1, 'one message, no "Remove?" prompt');
  assert.match(out.r.last.title, /Not removed/);
  assert.match(out.r.last.msg, /could not be read \(the bulk Neon queue \(BULK_NEON_PENDING\) could not be read: part of it is missing\)/);
  assert.match(out.r.last.msg, /Finish Neon copy for the last bulk run/);
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.SPLIT_TABS_CREATED)).sort(),
    ['Call_Legs_2026-09-07', 'Call_Legs_2026-09-08'], 'and the tabs stay on the list for the retry');
});

test('SPL-1 cleanup: with no build ledger it removes nothing and says what to deploy', function () {
  const ss = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-09-07': [HEADER] } });
  const tgt = makeFakeSpreadsheet({ id: 'tgt', sheets: {} });
  h.state.props = { TARGET_SS_ID: 'tgt', SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-07': 1 }) };
  const r = run('removeRebuiltSplitTabs', ss, [], { tgt: tgt });
  assert.ok(ss._sheet('Call_Legs_2026-09-07'));
  assert.match(r.last.title, /No build ledger yet/);
});

// ── FO-261-14 (owner 2026-12-02): the nightly prune applies option (a) itself ──
function pruneWith(opts) {
  const calls = { perCall: [], direct: [], owed: 0 };
  const ss = makeFakeSpreadsheet({ sheets: Object.fromEntries(opts.tabs.map((n) => [n, [HEADER]])) });
  const tgt = makeFakeSpreadsheet({ id: 'tgt', sheets: opts.ledger ? { 'Build Ledger': [['Date', 'Output', 'Built At']].concat(opts.ledger) } : {} });
  h.state.spreadsheet = ss;
  h.state.spreadsheetsById = { tgt: tgt };
  h.state.props = Object.assign({ TARGET_SS_ID: 'tgt', NEON_HOST: 'h' }, opts.props || {});
  const saved = {};
  ['retentionHistoryIsos_', 'retentionOwedIsos_', 'pendingImportPerCallCatchUp_', 'pendingImportDirectCatchUp_', 'getReachableNeonConn_']
    .forEach((k) => { saved[k] = h.ctx[k]; });
  h.ctx.retentionHistoryIsos_ = () => ({ has: () => true, dqeHas: () => true });
  h.ctx.retentionOwedIsos_ = () => { calls.owed++; return {}; };
  h.ctx.pendingImportPerCallCatchUp_ = (iso) => { calls.perCall.push(iso); return true; };
  h.ctx.pendingImportDirectCatchUp_ = (s, iso) => { calls.direct.push(iso); return true; };
  h.ctx.getReachableNeonConn_ = () => ({ close() {} });
  let res;
  try { res = plain(h.call('deleteOldCDRSheets')); } finally { Object.keys(saved).forEach((k) => { h.ctx[k] = saved[k]; }); }
  return { res: res, calls: calls, live: ss.getSheets().map((s) => s.getName()).sort() };
}

test('FO-261-14 prune: a rebuilt split tab goes after its hold, with NO per-call catch-up; an un-rebuilt one waits', function () {
  const t0 = Date.now() - 86400000;
  const out = pruneWith({
    tabs: ['Call_Legs_2026-09-08', 'Call_Legs_2026-09-09'],
    ledger: [['2026-09-08', 'DQE', new Date().toISOString()]],
    props: { SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-08': t0, 'Call_Legs_2026-09-09': t0 }) },
  });
  assert.deepEqual(out.live, ['Call_Legs_2026-09-09'], 'rebuilt -> removed; not rebuilt -> kept');
  assert.deepEqual(out.res.splitRemoved, ['Call_Legs_2026-09-08']);
  assert.match(out.res.splitWaiting[0], /Call_Legs_2026-09-09 \(not rebuilt since the split\)/);
  assert.deepEqual(out.calls.perCall, [], 'option (a): no per-call capture is written for a split tab');
  assert.deepEqual(out.calls.direct, [], 'nor the Direct catch-up');
  assert.equal(out.calls.owed, 0, 'nor the F9 owed-capture read');
  assert.deepEqual(Object.keys(JSON.parse(h.state.props.SPLIT_TABS_CREATED)), ['Call_Legs_2026-09-09'], 'the record drops what was removed');
});

test('FO-261-14 prune: a held split tab waits for its hold, no ledger means no delete, and other tabs keep the OFB-4 last check', function () {
  const t0 = Date.now() - 86400000;
  const held = pruneWith({
    tabs: ['Call_Legs_2026-09-08'], ledger: [['2026-09-08', 'DQE', new Date().toISOString()]],
    props: { SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-08': t0 }),
      RETENTION_HOLD: JSON.stringify({ 'Call_Legs_2026-09-08': Date.now() + 86400000 }) },
  });
  assert.deepEqual(held.live, ['Call_Legs_2026-09-08'], 'still held -> kept (the menu item can remove it sooner)');
  const noLedger = pruneWith({ tabs: ['Call_Legs_2026-09-08'], props: { SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-08': t0 }) } });
  assert.deepEqual(noLedger.live, ['Call_Legs_2026-09-08']);
  assert.match(noLedger.res.splitWaiting[0], /no build ledger/);
  const ordinary = pruneWith({ tabs: ['Call_Legs_2026-09-08'] });
  assert.deepEqual(ordinary.live, [], 'an ordinary over-age tab still goes through OFB-4');
  assert.deepEqual(ordinary.calls.perCall, ['2026-09-08'], 'and gets its per-call catch-up as before');
});

// ── BRS-2 (broad-scan 2026-12-18): the nightly prune knows the bulk Neon queue ──
// The bulk run's Neon copy reads a date's Call_Legs tab for inbound, outbound
// and the per-call Direct list. Only the manual "Remove Split Tabs" kept a tab
// that copy was still waiting on; the nightly prune deleted it, and the copy
// then found no tab and recorded nothing wrong.
function pruneWithBulk(opts) {
  const prev = h.ctx.bulkNeonPendingDatesStrict_;
  h.ctx.bulkNeonPendingDatesStrict_ = opts.bulk;
  try { return pruneWith(opts); } finally {
    if (prev === undefined) delete h.ctx.bulkNeonPendingDatesStrict_; else h.ctx.bulkNeonPendingDatesStrict_ = prev;
  }
}

test('BRS-2 prune: a rebuilt split tab still queued for the bulk Neon copy is KEPT and says why', function () {
  const t0 = Date.now() - 86400000;
  const out = pruneWithBulk({
    tabs: ['Call_Legs_2026-09-08', 'Call_Legs_2026-09-09'],
    ledger: [['2026-09-08', 'DQE', new Date().toISOString()], ['2026-09-09', 'DQE', new Date().toISOString()]],
    props: { SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-08': t0, 'Call_Legs_2026-09-09': t0 }) },
    bulk: () => ({ '2026-09-08': true }),
  });
  assert.deepEqual(out.live, ['Call_Legs_2026-09-08'], 'queued -> kept; rebuilt and not queued -> removed');
  assert.match(out.res.splitWaiting[0], /Call_Legs_2026-09-08 \(waiting for the bulk run's Neon copy \(it reads this tab\)\)/);
  assert.equal(out.res.historyError, null, 'a waiting tab is not a failure');
});

test('BRS-2 prune: a bulk Neon queue that cannot be read keeps every split tab and FAILS the row (no proof, no delete)', function () {
  const t0 = Date.now() - 86400000;
  let reads = 0;
  const out = pruneWithBulk({
    tabs: ['Call_Legs_2026-09-08', 'Call_Legs_2026-09-09'],
    ledger: [['2026-09-08', 'DQE', new Date().toISOString()], ['2026-09-09', 'DQE', new Date().toISOString()]],
    props: { SPLIT_TABS_CREATED: JSON.stringify({ 'Call_Legs_2026-09-08': t0, 'Call_Legs_2026-09-09': t0 }) },
    bulk: () => { reads++; throw new Error('the bulk Neon queue (BULK_NEON_PENDING) could not be read: part of it is missing'); },
  });
  assert.deepEqual(out.live, ['Call_Legs_2026-09-08', 'Call_Legs_2026-09-09']);
  assert.equal(reads, 1, 'read once per run');
  assert.match(out.res.historyError, /bulk Neon queue check: .*could not be read/);
  assert.match(out.res.splitWaiting[0], /the bulk run's Neon queue could not be read/);
});

test('BRS-2 prune: an ordinary over-age tab queued for the bulk Neon copy is owed, so it is kept too', function () {
  // retentionOwedIsos_ (the F9 read) now includes the bulk queue's dates.
  h.state.props = { BULK_NEON_PENDING: JSON.stringify({ dates: ['2026-06-02'], failed: { '2026-06-03': 'x' }, results: [] }) };
  h.state.spreadsheetsById = {};
  const prevTarget = h.ctx.getTargetSsId_, prevStrict = h.ctx.bulkNeonPendingDatesStrict_;
  h.ctx.getTargetSsId_ = undefined;
  h.ctx.bulkNeonPendingDatesStrict_ = () => {
    const st = JSON.parse(h.state.props.BULK_NEON_PENDING);
    const o = {}; st.dates.concat(Object.keys(st.failed)).forEach((d) => { o[d] = true; }); return o;
  };
  try {
    assert.deepEqual(Object.keys(plain(h.call('retentionOwedIsos_'))).sort(), ['2026-06-02', '2026-06-03'], 'queued AND failed dates');
    h.ctx.bulkNeonPendingDatesStrict_ = () => { throw new Error('unreadable'); };
    assert.throws(() => h.call('retentionOwedIsos_'), /unreadable/, 'the caller turns a throw into "keep the tab, fail the row"');
    h.ctx.bulkNeonPendingDatesStrict_ = undefined;
    assert.deepEqual(plain(h.call('retentionOwedIsos_')), {}, 'without that file loaded the read is simply empty');
  } finally {
    h.ctx.getTargetSsId_ = prevTarget; h.ctx.bulkNeonPendingDatesStrict_ = prevStrict; h.state.props = {};
  }
});
