'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

// Sub-queue Phase 1 -- the per-queue split of a DQE agent-day (col AI).
//
// Why it exists: a DQE row is keyed on (Date, Agent) with no queue dimension,
// so an agent on two departments' rosters shows the SAME all-queue figures in
// both departments' views and a combined view counts them twice. See
// docs/sub-queue-split-plan.md.
//
// The two properties that matter, and the reason this suite is worth its
// weight:
//
//   1. ADDITIVE -- cols A..AH must be BYTE-IDENTICAL to the pre-Phase-1 build.
//      The owner asked for pipeline changes to be additive precisely so a
//      regression here is impossible, and an assertion is the only way that
//      claim is worth anything.
//   2. RECONCILING -- the split must SUM BACK to the rollup. If it doesn't,
//      Phase 2's per-dept slices will disagree with the totals above them, and
//      that disagreement would look like a dashboard bug rather than a
//      pipeline one.

const h = loadGas({ project: 'cdr-report', files: ['buildDQEHistoricalData.js'] });
h.ctx.writeDQERowsToNeon = function () { return { skipped: 0 }; };
h.ctx.notifyNeonWriteFailure = function () {};

function rawRow(o) {
  const r = new Array(26).fill('');
  r[0]  = o.callId || '';
  r[1]  = o.legId != null ? String(o.legId) : '';
  r[2]  = o.start || '';
  r[6]  = o.talk || '';
  r[7]  = o.callTime || '';
  r[8]  = o.caller || '';
  r[11] = o.calleeName || '';
  r[14] = o.parentCall || '';
  r[22] = o.callerId || '';
  r[23] = o.missed ? 'Missed' : '';
  r[24] = o.abandoned ? 'Abandoned' : '';
  r[25] = o.answered ? 'Answered' : '';
  return r;
}

const IN = '03/09/2026 7:00:00';    // 25200s PST, inside [6:30, 15:00)
const IN2 = '03/09/2026 8:00:00';
const OUT = '03/09/2026 5:00:00';   // before the window

// Anna is on BOTH rosters and takes calls through BOTH queues -- the exact
// production shape (CSR + Spanish) that motivated the whole change.
function crossoverGrid() {
  return [new Array(26).fill('')].concat([
    rawRow({ callId: 'P1', legId: 0, start: IN,  talk: '0:03:00', calleeName: 'Anna', parentCall: 'N/A' }),
    rawRow({ callId: 'P2', legId: 0, start: IN2, talk: '0:05:00', calleeName: 'Anna', parentCall: 'N/A' }),
    rawRow({ callId: 'P3', legId: 0, start: IN,  talk: '0:02:00', calleeName: 'Anna', parentCall: 'N/A' }),
    // CSR queue (ext 103): one answered, one missed.
    rawRow({ callId: 'Q1', legId: 0, start: IN,  caller: 'CallQueue(103)', calleeName: 'Anna', parentCall: 'P1', callerId: 'A_Q_CSR', answered: true }),
    rawRow({ callId: 'Q2', legId: 0, start: IN,  caller: 'CallQueue(103)', calleeName: 'Anna', parentCall: 'P9', callerId: 'A_Q_CSR', missed: true }),
    // Spanish queue (ext 104): one answered.
    rawRow({ callId: 'Q3', legId: 0, start: IN2, caller: 'CallQueue(104)', calleeName: 'Anna', parentCall: 'P2', callerId: 'A_Q_Spanish', answered: true }),
    // Out of window -- must not appear in the split OR the rollup (INV-07).
    rawRow({ callId: 'Q4', legId: 0, start: OUT, caller: 'CallQueue(104)', calleeName: 'Anna', parentCall: 'P3', callerId: 'A_Q_Spanish', answered: true }),
  ]);
}

function build(rawGrid, sheetWidth) {
  const ss = makeFakeSpreadsheet({
    sheets: {
      'Raw Data': rawGrid,
      'DQE Historical Data': [new Array(sheetWidth || 34).fill('')],
      'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 103'], Spanish: ['Anna, 104'] }),
    },
  });
  const dqe = ss._sheet('DQE Historical Data');
  if (sheetWidth) dqe._maxColumns = sheetWidth;
  h.fn('buildDQEHistoricalData')(ss._sheet('Raw Data'), dqe);
  return dqe._data.slice(1);
}

function annaRow(rows) {
  return rows.filter(function (r) { return r[2] === 'Anna'; })[0];
}

function split(row) { return JSON.parse(row[34]); }


// -- Property 1: ADDITIVE ----------------------------------------------------

test('cols A..AH are BYTE-IDENTICAL to the pre-Phase-1 build', function () {
  const row = annaRow(build(crossoverGrid()));
  // These are the values the pre-Phase-1 build produced for this fixture,
  // frozen as literals. If a future edit to the split changes ANY of them the
  // change stopped being additive, which is the one thing that must not happen
  // to the pipeline.
  assert.equal(row.length, 37, 'Phase 1 added AI; Batch 3 added AJ/AK -- nothing else');
  // Batch 3: this fixture has no after-hours leg, so the pair is 0/0 and
  // every in-window figure below is untouched by their computation.
  assert.equal(row[35], 0, 'AJ after-hours answered');
  assert.equal(row[36], 0, 'AK after-hours TTT seconds');
  assert.equal(row[2], 'Anna');
  assert.equal(row[3], '103,104', 'D: both queue extensions, unchanged');
  assert.equal(row[4], 3, 'E: unique parents in window (P1, P2, P9)');
  assert.equal(row[5], 3, 'F: rung = in-window legs');
  assert.equal(row[6], 1, 'G: missed');
  assert.equal(row[7], 2, 'H: answered');
  assert.equal(row[8], '0:08:00', 'I: TTT = 180 + 300, out-of-window excluded');
  assert.equal(row[9], '0:04:00', 'J: ATT = mean(180, 300)');
});

test('a throwing split leaves the row -- and the day -- intact', function () {
  const real = h.ctx.dqeQueueSplitForAgent_;
  h.ctx.dqeQueueSplitForAgent_ = function () { throw new Error('boom'); };
  try {
    const row = annaRow(build(crossoverGrid()));
    assert.equal(row[5], 3, 'F: rung still written');
    assert.equal(row[8], '0:08:00', 'I: TTT still written');
    assert.equal(row[34], '', 'AI blank -- indistinguishable from a pre-Phase-1 row');
  } finally {
    h.ctx.dqeQueueSplitForAgent_ = real;
  }
});

test('a 34-wide sheet is WIDENED before the write instead of throwing', function () {
  // Sheets does not auto-expand columns: getRange past getMaxColumns throws
  // (the REP-10 lesson). Every existing production sheet is 34 wide, so
  // without the widen the FIRST build after deploy would throw and lose that
  // day -- the worst possible failure for an additive change.
  const rows = build(crossoverGrid(), 34);
  const row = annaRow(rows);
  assert.ok(row, 'the build completed on a narrow sheet');
  assert.equal(row.length, 37, 'widened to the Batch 3 width (AI + AJ/AK)');
  assert.ok(row[34] && row[34] !== '', 'and the split still landed');
});


// -- Property 2: RECONCILING -------------------------------------------------

test('the split sums back to the rollup, per metric', function () {
  const row = annaRow(build(crossoverGrid()));
  const s = split(row);
  const sum = function (k) {
    return Object.keys(s).reduce(function (a, q) { return a + s[q][k]; }, 0);
  };
  assert.equal(sum('r'), row[5], 'rung');
  assert.equal(sum('m'), row[6], 'missed');
  assert.equal(sum('a'), row[7], 'answered');
  assert.equal(sum('u'), row[4], 'unique parents');
  assert.equal(sum('t'), 480, 'talk seconds == TTT 0:08:00');
});

test('each queue carries only its OWN calls -- the reported bug', function () {
  const s = split(annaRow(build(crossoverGrid())));
  assert.deepEqual(Object.keys(s).sort(), ['A_Q_CSR', 'A_Q_Spanish']);
  assert.equal(s.A_Q_CSR.r, 2, 'CSR: one answered + one missed');
  assert.equal(s.A_Q_CSR.a, 1);
  assert.equal(s.A_Q_CSR.m, 1);
  assert.equal(s.A_Q_CSR.t, 180, 'only P1 talk');
  assert.equal(s.A_Q_Spanish.r, 1, 'Spanish: one answered, NOT the CSR calls');
  assert.equal(s.A_Q_Spanish.a, 1);
  assert.equal(s.A_Q_Spanish.m, 0);
  assert.equal(s.A_Q_Spanish.t, 300, 'only P2 talk');
});

test('out-of-window legs are excluded from the split too (INV-07)', function () {
  const s = split(annaRow(build(crossoverGrid())));
  // Q4 is a Spanish leg at 5:00 AM PST. If the split scanned all-day legs
  // instead of windowLegs it would show 2 rung on Spanish and stop summing to
  // the rollup -- the silent divergence this pins.
  assert.equal(s.A_Q_Spanish.r, 1);
});

test('missed TIMES are per-queue and CST-shifted, ready for Phase 3', function () {
  const s = split(annaRow(build(crossoverGrid())));
  assert.equal(s.A_Q_CSR.mt, '9:00:00',
    'INV-20: stored CST (7:00 PST + 2h), matching the K-AC slot convention');
  assert.equal(s.A_Q_Spanish.mt, '', 'a queue with no misses carries no times');
});


// -- The pure helper, including the cases the fixture cannot reach ------------

test('a parent reached through TWO queues is attributed to ONE (earliest leg)', function () {
  // Overflow: the same call rings the agent on CSR, then again on Spanish.
  // Counting its unique-parent and talk time in BOTH queues would make the
  // split EXCEED the rollup. Rare and silent, which is why it is pinned.
  const legs = [
    { queueName: 'A_Q_Spanish', parentCallId: 'P1', startPST: 200, missed: false, answered: true },
    { queueName: 'A_Q_CSR',     parentCallId: 'P1', startPST: 100, missed: false, answered: true },
  ];
  const s = JSON.parse(h.call('dqeQueueSplitForAgent_', legs,
    function () { return 60; }, function (x) { return String(x); }));
  assert.equal(s.A_Q_CSR.u, 1, 'the EARLIEST leg owns the parent');
  assert.equal(s.A_Q_Spanish.u, 0, 'and the later queue does not double-count it');
  assert.equal(s.A_Q_CSR.t + s.A_Q_Spanish.t, 60, 'talk counted exactly once');
  assert.equal(s.A_Q_CSR.r + s.A_Q_Spanish.r, 2, 'but BOTH rings still count as rung');
});

test("a literal 'N/A' parent id never becomes a phantom unique (REP-4)", function () {
  const legs = [
    { queueName: 'A_Q_CSR', parentCallId: 'N/A', startPST: 100, missed: false, answered: true },
    { queueName: 'A_Q_CSR', parentCallId: 'N/A', startPST: 200, missed: false, answered: true },
  ];
  const s = JSON.parse(h.call('dqeQueueSplitForAgent_', legs,
    function () { return 60; }, function (x) { return String(x); }));
  assert.equal(s.A_Q_CSR.u, 0, "'N/A' is truthy -- it would collapse into one phantom parent");
  assert.equal(s.A_Q_CSR.r, 2, 'the legs themselves still count');
});

test('an empty window yields {} -- distinct from a pre-Phase-1 blank cell', function () {
  const out = h.call('dqeQueueSplitForAgent_', [],
    function () { return 0; }, function (x) { return String(x); });
  assert.equal(out, '{}',
    'readers must be able to tell "computed, nothing in window" from "never computed"');
});

test('ATT is derivable per queue from t/n, on the rollup denominator', function () {
  const legs = [
    { queueName: 'A_Q_CSR', parentCallId: 'P1', startPST: 100, missed: false, answered: true },
    { queueName: 'A_Q_CSR', parentCallId: 'P2', startPST: 200, missed: false, answered: true },
    { queueName: 'A_Q_CSR', parentCallId: 'P3', startPST: 300, missed: true,  answered: false },
  ];
  const talk = { P1: 100, P2: 200, P3: 0 };
  const s = JSON.parse(h.call('dqeQueueSplitForAgent_', legs,
    function (pid) { return talk[pid] || 0; }, function (x) { return String(x); }));
  assert.equal(s.A_Q_CSR.t, 300);
  assert.equal(s.A_Q_CSR.n, 2,
    'n counts parents with talk > 0 -- the rollup ATT denominator, NOT rung');
  assert.equal(s.A_Q_CSR.t / s.A_Q_CSR.n, 150);
});


// ============================================================================
// Sub-queue Phase 2 -- the READER. applyQueueSplitToRows_ narrows each source
// row to the department's own queues BEFORE computeSummary_'s aggregation
// loop, so every rule inside that loop (E5 prior window, INV-53 floater gate,
// diagnostics, totals) inherits the narrowing without changing.
//
// This is where the REPORTED bug is actually fixed: before Phase 2 a
// Spanish-only view showed a crossover agent's CSR calls too.
// ============================================================================

const hData = loadGas({
  files: ['Config.gs', 'Util.gs', 'CompanyOverview.gs', 'DeptConfig.gs', 'Data.gs'],
});

function srcRow(o) {
  return {
    dateIso: o.date || '2026-07-20', agent: o.agent || 'Anna',
    totalUnique: o.u || 0, totalRung: o.r || 0, totalMissed: o.m || 0,
    totalAnswered: o.a || 0, tttSec: o.t || 0, attSec: o.att || 0,
    avgAbdWaitSec: o.aaw || 0, csrAvgAbdWaitSec: o.caw || 0,
    queueSplit: o.split == null ? '' : o.split,
  };
}

// Anna's day: 6 CSR rings + 4 Spanish rings. The rollup (what every column
// A..AH holds) is the sum; each dept must now see only its own half.
const ANNA_SPLIT = JSON.stringify({
  A_Q_CSR:     { u: 5, r: 6, m: 2, a: 4, t: 400, n: 4, mt: '9:00:00,9:30:00' },
  A_Q_Spanish: { u: 4, r: 4, m: 1, a: 3, t: 300, n: 3, mt: '10:00:00' },
});

// S2-0: the narrowing is GATED on QUEUE_SPLIT_SCOPE=dept and defaults OFF, so
// every test that exercises the narrowing must turn it on explicitly. Doing it
// here (rather than once at module load) keeps each test honest about which
// mode it is asserting -- the default-off behavior gets its own test below.
function enableQueueScope_() {
  hData.ctx.PropertiesService.getScriptProperties()
    .setProperty('QUEUE_SPLIT_SCOPE', 'dept');
}

function withQueues(map) {
  enableQueueScope_();
  hData.ctx.inboundQueuesForDept_ = function (d) { return map[d] || []; };
}

test('P2: a dept sees ONLY its own queue\'s calls -- the reported bug', function () {
  withQueues({ Spanish: ['A_Q_Spanish'], CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, m: 3, a: 7, u: 9, t: 700, att: 100, split: ANNA_SPLIT })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'Spanish');
  assert.equal(rows[0].totalRung, 4, 'was 10 -- the CSR rings are no longer Spanish\'s');
  assert.equal(rows[0].totalMissed, 1);
  assert.equal(rows[0].totalAnswered, 3);
  assert.equal(rows[0].totalUnique, 4);
  assert.equal(rows[0].tttSec, 300);
  assert.equal(rows[0].attSec, 100, 'ATT recomputed on THIS queue\'s denominator (300/3)');
  assert.equal(rows[0].queueScoped, true);
  assert.equal(info.applied, 1);
});

test('P2: the two depts\' slices PARTITION the rollup -- nothing is lost or doubled', function () {
  withQueues({ Spanish: ['A_Q_Spanish'], CSR: ['A_Q_CSR'] });
  const csr = [srcRow({ r: 10, m: 3, a: 7, u: 9, t: 700, split: ANNA_SPLIT })];
  const spa = [srcRow({ r: 10, m: 3, a: 7, u: 9, t: 700, split: ANNA_SPLIT })];
  hData.call('applyQueueSplitToRows_', csr, 'CSR');
  hData.call('applyQueueSplitToRows_', spa, 'Spanish');
  assert.equal(csr[0].totalRung + spa[0].totalRung, 10, 'sums back to the rollup');
  assert.equal(csr[0].totalMissed + spa[0].totalMissed, 3);
  assert.equal(csr[0].totalAnswered + spa[0].totalAnswered, 7);
  assert.equal(csr[0].tttSec + spa[0].tttSec, 700);
});

test('P2: a queue belonging to NEITHER dept is dropped, not silently absorbed', function () {
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, split: ANNA_SPLIT })];
  hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 6, 'only CSR\'s 6 -- Spanish\'s 4 belong to Spanish');
});

// -- the three fail-open paths. Showing a dept ZERO calls is far worse than
// showing it too many, so every uncertainty keeps the rollup.

test('P2: a PARENT narrows to its OWN queues, not its child\'s as well', function () {
  // queuesForDept_ rolls child queues into a parent by default (INV-51), which
  // is right for a QCD rollup and WRONG here. Without includeChildren:false,
  // CSR's narrowing set contains A_Q_Spanish: the "CSR only" tab still shows
  // Spanish's calls, AND a combined view -- which builds Spanish from its own
  // computeSummary_ call -- counts them twice. Shipped in Phase 2 and found
  // only when the owner's CSR/Spanish totals moved after a re-import.
  var askedWith = null;
  enableQueueScope_();   // S2-0 gate (this test sets its own accessor, not withQueues)
  hData.ctx.inboundQueuesForDept_ = function (d, opts) {
    askedWith = opts;
    // Mimic the real accessor: children roll in UNLESS told otherwise.
    if (d !== 'CSR') return ['A_Q_Spanish'];
    return (opts && opts.includeChildren === false)
      ? ['A_Q_CSR'] : ['A_Q_CSR', 'A_Q_Spanish'];
  };
  const rows = [srcRow({ r: 10, m: 3, a: 7, u: 9, t: 700, split: ANNA_SPLIT })];
  hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.ok(askedWith && askedWith.includeChildren === false,
    'the narrowing MUST ask for own-queues-only');
  assert.equal(rows[0].totalRung, 6,
    "CSR's own 6 -- if Spanish's 4 came along, the 'CSR only' tab would be "
    + 'showing exactly what the sub-queue feature exists to separate');
});

test('P2 fail-open: a dept with NO mapped queues keeps its rollup, not zeros', function () {
  withQueues({});
  const rows = [srcRow({ r: 10, m: 3, a: 7, split: ANNA_SPLIT })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'Unmapped');
  assert.equal(rows[0].totalRung, 10, 'narrowing to an empty queue set would read as "nobody worked"');
  assert.equal(rows[0].queueScoped, undefined);
  assert.equal(info.queues.length, 0);
  assert.equal(info.applied, 0);
});

test('P2 fail-open: a row with NO split keeps its rollup (pre-Phase-1 date)', function () {
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, split: '' })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 10);
  assert.equal(rows[0].queueScoped, undefined, 'and it is FLAGGED as un-narrowed');
  assert.equal(info.unsplitRows, 1);
});

test('P2 fail-open: unparseable split JSON keeps the rollup instead of throwing', function () {
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, split: '{not json' })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 10);
  assert.equal(info.unsplitRows, 1);
});

test('P2: an empty split {} narrows to ZERO -- it means "nothing in the window"', function () {
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, split: '{}' })];
  hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 0,
    "'{}' is COMPUTED-and-empty, unlike '' which is never-computed -- the "
    + 'distinction Phase 1 stores it for');
  assert.equal(rows[0].queueScoped, true);
});

// -- S2-0: the narrowing is off unless explicitly enabled -------------------

test('S2-0: narrowing is OFF by default -- rows keep the all-queue rollup', function () {
  // The whole point of the gate. applyQueueSplitToRows_ is called from ONE
  // place (computeSummary_), so with Phases 3/4 unstarted the narrowing reached
  // My Department + the digests while Overview / Insights / IR / Missed / the
  // ALERT engine all still reported all-queue figures for the same dept and
  // window. Until every surface narrows, one consistent definition beats a
  // better definition applied to a minority of them.
  hData.ctx.PropertiesService.getScriptProperties().deleteProperty('QUEUE_SPLIT_SCOPE');
  hData.ctx.inboundQueuesForDept_ = function () { return ['A_Q_CSR']; };
  const rows = [srcRow({ r: 10, m: 3, a: 7, u: 9, t: 700, split: ANNA_SPLIT })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 10, 'untouched rollup');
  assert.equal(rows[0].queueScoped, undefined);
  assert.equal(info.applied, 0);
  assert.equal(info.scope, 'off');
  assert.equal(Object.keys(info.dates).length, 0, 'no split-aware dates -> the client renders no coverage chip');
});

test('S2-0: an unrecognized QUEUE_SPLIT_SCOPE value is treated as off, not on', function () {
  hData.ctx.PropertiesService.getScriptProperties()
    .setProperty('QUEUE_SPLIT_SCOPE', 'yes please');
  hData.ctx.inboundQueuesForDept_ = function () { return ['A_Q_CSR']; };
  const rows = [srcRow({ r: 10, split: ANNA_SPLIT })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 10, 'a typo must not silently enable a scoping change');
  assert.equal(info.scope, 'off');
});

// -- B-1: fail-open #4, the mapping-matches-nothing case --------------------

test('B-1: a dept whose mapped queues match NOTHING keeps the rollup, not zero', function () {
  // The reachable config fault: queuesForDept_ returns QCD-canonical names
  // (A_Q_CustomerSuccess) while a split's keys are the RAW pipeline names
  // (A_Q_CSR). Before this guard the dept reported ZERO calls and every chip
  // stayed silent, because the range WAS split-aware.
  withQueues({ CSR: ['A_Q_CustomerSuccess'] });
  const rows = [
    srcRow({ date: '2026-07-20', r: 10, m: 3, a: 7, u: 9, t: 700, att: 175, split: ANNA_SPLIT }),
    srcRow({ date: '2026-07-21', r: 4,  m: 1, a: 3, u: 4, t: 300, att: 100, split: ANNA_SPLIT }),
  ];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 10, 'rolled back to the all-queue figure');
  assert.equal(rows[0].attSec, 175, 'ATT restored exactly, not recomputed');
  assert.equal(rows[1].totalRung, 4);
  assert.equal(rows[0].queueScoped, undefined, 'and NOT claimed as narrowed');
  assert.equal(rows[1].queueScoped, undefined);
  assert.equal(info.applied, 0);
  assert.equal(info.fellOpenUnmatched, true);
  assert.equal(Object.keys(info.dates).length, 0,
    'no split-aware dates either -- claiming coverage while serving the rollup '
    + 'is what made this invisible');
  assert.equal(info.unmatchedQueues.join(','), 'A_Q_CSR,A_Q_Spanish');
});

test('B-1: a PARTIAL mismatch still narrows, but reports the dropped queue', function () {
  // CSR claims one of the two queues present. Narrowing is correct for the one
  // it claims, so this must NOT roll back -- but the other queue's calls are
  // being dropped from CSR's totals and something has to say so.
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, split: ANNA_SPLIT })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 6, 'still narrowed');
  assert.equal(info.fellOpenUnmatched, false, 'a partial match is not a config failure');
  assert.equal(info.unmatchedQueues.join(','), 'A_Q_Spanish');
});

test('B-1: an idle window ({} splits) still narrows to zero -- not a mapping fault', function () {
  // The distinction the guard turns on. '{}' carries NO queue names, so there
  // is no evidence the mapping is wrong -- it means "this agent worked nothing
  // in the window". Failing open here would re-introduce the very bug Phase 2
  // fixes (an agent's other-dept calls showing up in this dept).
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, split: '{}' })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 0);
  assert.equal(info.fellOpenUnmatched, false);
  assert.equal(info.unmatchedQueues.length, 0);
});

test('B-1: one crossover agent working entirely elsewhere is NOT a mapping fault', function () {
  // Anna's whole day was Spanish; Bob's was CSR. CSR's mapping is fine, so the
  // window must stay narrowed -- Anna correctly contributes 0 to CSR. Judging
  // this per-ROW instead of per-window would roll Anna's Spanish calls into
  // CSR's totals.
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [
    srcRow({ agent: 'Anna', r: 4, split: JSON.stringify({ A_Q_Spanish: { r: 4, a: 3 } }) }),
    srcRow({ agent: 'Bob',  r: 6, split: JSON.stringify({ A_Q_CSR: { r: 6, a: 4 } }) }),
  ];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(info.fellOpenUnmatched, false, 'CSR matched Bob -- the mapping works');
  assert.equal(rows[0].totalRung, 0, "Anna's Spanish-only day is correctly 0 for CSR");
  assert.equal(rows[1].totalRung, 6);
});

test('DATA-1: the B-1 verdict reads the dept ROSTER rows -- one other dept\'s call cannot mask a mapping fault', function () {
  // CSR is mapped to the canonical name only (the fault B-1 exists for), and a
  // SALES agent took one Backup CSR call. computeSummary_ hands the helper every
  // agent's rows; the Overview and Alerts hand it CSR's roster rows. Before
  // DATA-1 the first set "matched" via the Sales row and narrowed CSR's Cara to
  // ZERO while the other surfaces fell open on the same data.
  withQueues({ CSR: ['A_Q_CustomerSuccess', 'Backup CSR'] });
  const mk = function () {
    return [
      srcRow({ agent: 'Cara', r: 10, a: 8, m: 2, split: JSON.stringify({ A_Q_CSR: { r: 10, a: 8, m: 2 } }) }),
      srcRow({ agent: 'Sam',  r: 12, a: 12,     split: JSON.stringify({ A_Q_Sales: { r: 11, a: 11 }, 'Backup CSR': { r: 1, a: 1 } }) }),
    ];
  };
  const all = mk();
  const infoAll = hData.call('applyQueueSplitToRows_', all, 'CSR', { assessAgents: ['Cara'] });
  assert.equal(infoAll.fellOpenUnmatched, true, 'the roster (Cara) matched nothing -- a mapping fault');
  assert.equal(all[0].totalRung, 10, 'Cara keeps the all-queue figure instead of reading as zero');
  assert.deepEqual(Array.from(infoAll.unmatchedQueues), ['A_Q_CSR'],
    'and the report names only CSR\'s own unmatched queue, not every other dept\'s');

  // The same verdict over the roster-only rows the Overview / Alerts pass.
  const rosterOnly = hData.call('queueSplitNarrowedCopy_', [mk()[0]], 'CSR');
  assert.equal(rosterOnly.info.fellOpenUnmatched, true);
  assert.equal(rosterOnly.rows[0].totalRung, 10, 'every surface agrees');
});

test('DATA-1: without a roster the verdict falls back to every row (pre-DATA-1 behaviour)', function () {
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [
    srcRow({ agent: 'Anna', r: 4, split: JSON.stringify({ A_Q_Spanish: { r: 4 } }) }),
    srcRow({ agent: 'Bob',  r: 6, split: JSON.stringify({ A_Q_CSR: { r: 6 } }) }),
  ];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR', { assessAgents: [] });
  assert.equal(info.fellOpenUnmatched, false, 'Bob matched -- assessed over all rows');
  assert.equal(rows[0].totalRung, 0);
});

test('DATA-1: every reader that owns its row set passes the roster as B-1 evidence', function () {
  const fs = require('fs'), path = require('path');
  const dir = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
  ['Data.gs', 'IndividualReport.gs', 'InsightsReport.gs', 'MissedCallsReport.gs'].forEach(function (f) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8').replace(/function applyQueueSplitToRows_\(/g, '');
    const calls = src.match(/applyQueueSplitToRows_\((?:srcRows|dalRows)[^)]*\)/g) || [];
    assert.ok(calls.length >= 1, f + ' calls the helper');
    calls.forEach(function (c) {
      assert.ok(/assessAgents:\s*roster\.names/.test(c), f + ': ' + c + ' must pass assessAgents');
    });
  });
});

test('P2: queue names match case-insensitively across the two name spaces', function () {
  withQueues({ CSR: ['a_q_csr'] });   // Dept Config casing need not match capture casing
  const rows = [srcRow({ r: 10, split: ANNA_SPLIT })];
  hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].totalRung, 6);
});

test('P2: split-aware DATES are reported for the coverage note', function () {
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [
    srcRow({ date: '2026-07-18', r: 10, split: '' }),          // pre-split
    srcRow({ date: '2026-07-20', r: 10, split: ANNA_SPLIT }),
    srcRow({ date: '2026-07-21', r: 10, split: ANNA_SPLIT }),
  ];
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.deepEqual(Object.keys(info.dates).sort(), ['2026-07-20', '2026-07-21'],
    'the earliest of these becomes the "per-queue detail starts" date');
  assert.equal(info.unsplitRows, 1);
});

test('P2 + P0: a SCOPED crossover row is never de-duplicated in the combined total', function () {
  // Phase 0 subtracts a repeat because both depts carried the SAME all-queue
  // figures. Once the rows are narrowed they carry DIFFERENT figures that
  // partition the day, so summing is correct and subtracting would UNDER-count.
  // This inversion is the one place the two phases could silently fight.
  const scoped = function (dept, r) {
    return { meta: { department: dept },
             rows: [{ agent: 'Anna', matchedViaRoster: true, queueScoped: true,
                      totalRung: r, totalMissed: 0, totalAnswered: r,
                      totalUnique: r, tttSeconds: 0 }],
             totals: { totalRung: r, totalMissed: 0, totalAnswered: r,
                       totalUnique: r, tttSeconds: 0, rosterAgentCount: 1,
                       queueOnlyAgentCount: 0 },
             qcd: null, csrTransfer: null,
             diagnostics: { rosterWithNoData: [], queueOnlyMatched: [] } };
  };
  const a = scoped('CSR', 6), b = scoped('Spanish', 4);
  const r = hData.call('combineSummaries_', a, [a, b]);
  assert.equal(r.totals.totalRung, 10,
    'the slices partition the day -- 6 + 4, NOT 6 (which is what de-duping would give)');
  assert.equal(r.totals.crossoverAgentCount, 0,
    'and no caption is rendered, because nothing was double-counted');
});

// -- Adoption round: slot narrowing + the non-mutating copy variant -----------

test('ADOPT: narrowSlots rebuilds the K..AC timeline from the dept queues\' mt', function () {
  withQueues({ CSR: ['A_Q_CSR'], Spanish: ['A_Q_Spanish'] });
  const rows = [srcRow({ r: 10, m: 3, a: 7, split: ANNA_SPLIT })];
  // 19 slots, 8:00 CST start: 9:00:00 -> idx 2, 9:30:00 -> idx 3, 10:00:00 -> idx 4.
  rows[0].slots = new Array(19).fill('');
  rows[0].slots[2] = '9:00:00';
  rows[0].slots[3] = '9:30:00';
  rows[0].slots[4] = '10:00:00';
  hData.call('applyQueueSplitToRows_', rows, 'CSR', { narrowSlots: true });
  assert.equal(rows[0].slots[2], '9:00:00', 'CSR keeps its own missed times');
  assert.equal(rows[0].slots[3], '9:30:00');
  assert.equal(rows[0].slots[4], '', 'Spanish\'s 10:00 ring is no longer CSR\'s');
  assert.equal(rows[0].totalMissed, 2, 'timeline agrees with the narrowed count');
});

test('ADOPT: without narrowSlots the slots are untouched (Phase 2 callers unchanged)', function () {
  withQueues({ CSR: ['A_Q_CSR'] });
  const rows = [srcRow({ r: 10, split: ANNA_SPLIT })];
  rows[0].slots = new Array(19).fill('');
  rows[0].slots[4] = '10:00:00';
  hData.call('applyQueueSplitToRows_', rows, 'CSR');
  assert.equal(rows[0].slots[4], '10:00:00');
});

test('ADOPT: the B-1 full rollback restores the ORIGINAL slots, not the narrowed ones', function () {
  // Dept claims a queue name that matches NOTHING in the window's splits ->
  // whole-window rollback. The slots must come back too.
  withQueues({ CSR: ['A_Q_TotallyDifferent'] });
  const rows = [srcRow({ r: 10, m: 3, split: ANNA_SPLIT })];
  const originalSlots = new Array(19).fill('');
  originalSlots[2] = '9:00:00'; originalSlots[4] = '10:00:00';
  rows[0].slots = originalSlots;
  const info = hData.call('applyQueueSplitToRows_', rows, 'CSR', { narrowSlots: true });
  assert.equal(info.fellOpenUnmatched, true);
  assert.equal(rows[0].totalRung, 10, 'counts rolled back');
  assert.equal(rows[0].slots, originalSlots, 'slots rolled back to the same reference');
});

test('ADOPT: queueSplitNarrowedCopy_ -- off returns the SAME array untouched; dept narrows CLONES only', function () {
  // Off: zero-copy.
  hData.ctx.PropertiesService.getScriptProperties().setProperty('QUEUE_SPLIT_SCOPE', 'off');
  const rows = [srcRow({ r: 10, split: ANNA_SPLIT })];
  const off = hData.call('queueSplitNarrowedCopy_', rows, 'CSR');
  assert.equal(off.rows, rows, 'same reference, no clones');
  assert.equal(off.info.scope, 'off');
  assert.equal(rows[0].totalRung, 10);

  // Dept: the shared originals stay pristine -- the Overview/Alerts rule.
  withQueues({ CSR: ['A_Q_CSR'] });
  const shared = [srcRow({ r: 10, m: 3, a: 7, t: 700, split: ANNA_SPLIT })];
  const narrowed = hData.call('queueSplitNarrowedCopy_', shared, 'CSR');
  assert.notEqual(narrowed.rows, shared);
  assert.equal(narrowed.rows[0].totalRung, 6, 'clone narrowed');
  assert.equal(shared[0].totalRung, 10, 'the SHARED original is untouched -- dept A must not leak into dept B');
  assert.ok(!shared[0].queueScoped);
});

// L7 (broad-scan 2026-08-27): on a range STRADDLING the split changeover,
// an agent's row-level `queueScoped` is ANDed across days, so two
// PARTIALLY-narrowed appearances both read un-scoped while carrying
// DIFFERENT figures. Phase 0's subtraction premise (both appearances carry
// the SAME whole-day figures) no longer holds -- subtracting the whole
// second appearance under-counted the narrowed days. Figures-equality now
// gates the dedup: unequal -> no subtraction (fail open, transient state),
// and the grand total then simply equals the sum of the subtotals.
test('L7: mixed-changeover crossover rows (un-scoped but UNEQUAL figures) are not subtracted', function () {
  const part = function (dept, r) {
    return { meta: { department: dept },
             rows: [{ agent: 'Anna', matchedViaRoster: true, queueScoped: false,
                      totalRung: r, totalMissed: 0, totalAnswered: r,
                      totalUnique: r, tttSeconds: 0 }],
             totals: { totalRung: r, totalMissed: 0, totalAnswered: r,
                       totalUnique: r, tttSeconds: 0, rosterAgentCount: 1,
                       queueOnlyAgentCount: 0 },
             qcd: null, csrTransfer: null,
             diagnostics: { rosterWithNoData: [], queueOnlyMatched: [] } };
  };
  // Mixed changeover: dept A saw 8 (narrowed on some days), dept B saw 6.
  const a = part('CSR', 8), b = part('Spanish', 6);
  const mixed = hData.call('combineSummaries_', a, [a, b]);
  assert.equal(mixed.totals.totalRung, 14, 'unequal figures -> no subtraction');
  assert.equal(mixed.totals.crossoverAgentCount, 0, 'no caption -- nothing was subtracted');

  // The Phase-0 premise case still dedups: identical whole-day figures.
  const c = part('CSR', 8), d = part('Spanish', 8);
  const dup = hData.call('combineSummaries_', c, [c, d]);
  assert.equal(dup.totals.totalRung, 8, 'identical figures -> the repeat is subtracted');
  assert.equal(dup.totals.crossoverAgentCount, 1);
});

// DATA-8 (broad-scan 2026-10-12): MIXED narrowed + B-1 fall-open crossover.
// Dept A narrowed Anna to its own queues (a scoped slice); dept B's whole
// window fell open (B-1), so B's row carries Anna's ALL-queue day, which
// already contains A's slice. Summing both counted the slice twice.
test('DATA-8: a narrowed slice is dropped when another dept fell open to the all-queue superset', function () {
  const part = function (dept, r, scoped, fellOpen) {
    return { meta: { department: dept, queueSplitFellOpen: !!fellOpen },
             rows: [{ agent: 'Anna', matchedViaRoster: true, queueScoped: !!scoped,
                      totalRung: r, totalMissed: 0, totalAnswered: r,
                      totalUnique: r, tttSeconds: r * 10, daysActive: 1 }],
             totals: { totalRung: r, totalMissed: 0, totalAnswered: r,
                       totalUnique: r, tttSeconds: r * 10, rosterAgentCount: 1,
                       queueOnlyAgentCount: 0, ansPerDayAnswered: r, ansPerDayAgentDays: 1 },
             qcd: null, csrTransfer: null,
             diagnostics: { rosterWithNoData: [], queueOnlyMatched: [] } };
  };
  // A narrowed (6 of Anna's 10), B fell open (all 10).
  const a = part('CSR', 6, true, false), b = part('Spanish', 10, false, true);
  const r = hData.call('combineSummaries_', a, [a, b]);
  assert.equal(r.totals.totalRung, 10, 'the all-queue day, once -- not 6 + 10');
  assert.equal(r.totals.tttSeconds, 100);
  assert.equal(r.totals.rosterAgentCount, 1, 'one agent');
  assert.equal(r.totals.crossoverAgentCount, 1, 'the caption explains the subtotals no longer add up');
  assert.equal(r.totals.ansPerDay, 10, 'the per-agent-day pair counts Anna once');
  // Order does not matter.
  const r2 = hData.call('combineSummaries_', b, [b, a]);
  assert.equal(r2.totals.totalRung, 10);

  // An un-scoped row that did NOT fall open (a changeover range, partly
  // narrowed -- L7) is no superset: left summed, fail open.
  const c = part('CSR', 6, true, false), d = part('Spanish', 7, false, false);
  const mixed = hData.call('combineSummaries_', c, [c, d]);
  assert.equal(mixed.totals.totalRung, 13);
  assert.equal(mixed.totals.crossoverAgentCount, 0);

  // Two narrowed slices still partition the day (the P2 + P0 rule above).
  const e = part('CSR', 6, true, false), f = part('Spanish', 4, true, false);
  assert.equal(hData.call('combineSummaries_', e, [e, f]).totals.totalRung, 10);
});

// L3 (broad-scan 2026-08-27): EVERY Overview accumulation pass narrows.
// The card `periods` (Yesterday/Last30/YTD) + 30/60/90-day chart pass was
// rebuilt per-dept through queueSplitNarrowedCopy_ like the main pass and
// the YTD endpoint -- under QUEUE_SPLIT_SCOPE=dept the same day used to
// show different numbers on a card's tile vs its period row vs the chart.
// The narrowing behavior itself is pinned above at the helper level; this
// pins the ROUTING (the FO-1 source-pin pattern): three narrowed passes.
test('L3: CompanyOverview routes all three accumulation passes through queueSplitNarrowedCopy_', function () {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..',
    'apps-script', 'department-dashboard', 'CompanyOverview.gs'), 'utf8');
  const calls = (src.match(/queueSplitNarrowedCopy_\(/g) || []).length;
  assert.ok(calls >= 3,
    'main per-dept pass + periods/chart pass (L3) + YTD endpoint must all narrow; found ' + calls);
  // NUM-4: the periods pass names the tile's 30-day span for its fail-open verdict.
  assert.match(src, /pRows = queueSplitNarrowedCopy_\(pRows, d, \{ verdictFromIso: trendStartIso,\s*evidenceSpan: \{ from: readFromIso, to: '9999-12-31' \} \}\)\.rows/,
    'the periods/90-day-chart pass narrows per dept');
});

// -- R49: the early CSR-family floor flows into the split ---------------------
// The split is computed FROM windowLegs, so it inherits the per-queue floor by
// construction. Pinned anyway: if a future refactor gives the split its own
// window it would stop summing back to the rollup -- silently, as a wrong
// number rather than an error, which is the whole failure mode AI exists under.

test('R49: an early CSR-family leg appears in the split AND still sums to the rollup', function () {
  const grid = [new Array(26).fill('')].concat([
    rawRow({ callId: 'P1', legId: 0, start: IN, talk: '0:03:00', calleeName: 'Anna', parentCall: 'N/A' }),
    rawRow({ callId: 'Q1', legId: 0, start: IN, caller: 'CallQueue(103)', calleeName: 'Anna',
             parentCall: 'P1', callerId: 'A_Q_CSR', answered: true }),
    // 6:10 AM PST -- inside the CSR family's floor, outside everyone else's.
    rawRow({ callId: 'PE', legId: 0, start: '03/09/2026 6:10:00', talk: '0:01:00',
             calleeName: 'Anna', parentCall: 'N/A' }),
    rawRow({ callId: 'QE', legId: 0, start: '03/09/2026 6:10:00', caller: 'CallQueue(103)',
             calleeName: 'Anna', parentCall: 'PE', callerId: 'A_Q_CSR', answered: true }),
    // Same instant on a NON-family queue -- still out, in the split as in the rollup.
    rawRow({ callId: 'PS', legId: 0, start: '03/09/2026 6:10:00', talk: '0:04:00',
             calleeName: 'Anna', parentCall: 'N/A' }),
    rawRow({ callId: 'QS', legId: 0, start: '03/09/2026 6:10:00', caller: 'CallQueue(104)',
             calleeName: 'Anna', parentCall: 'PS', callerId: 'A_Q_Sales', answered: true }),
  ]);
  const row = annaRow(build(grid));
  const s = split(row);
  assert.equal(s.A_Q_CSR.r, 2, 'the early CSR leg is in the split');
  assert.equal(s.A_Q_CSR.a, 2);
  assert.equal(s.A_Q_Sales, undefined, 'the non-family queue contributes nothing at 6:10');
  // The sum-back property, which is what actually protects the rollup.
  const sumR = Object.keys(s).reduce(function (n, k) { return n + s[k].r; }, 0);
  const sumA = Object.keys(s).reduce(function (n, k) { return n + s[k].a; }, 0);
  assert.equal(sumR, row[5], 'split rung sums to F');
  assert.equal(sumA, row[7], 'split answered sums to H');
});

// AC-3 (owner 2026-11-04): two NARROWED rows of one crossover agent partition
// their calls but not their days -- the team ans/day must count each working
// day once, or a CSR + Spanish agent's day reads as two agent-days.
test('AC-3: the combined ans/day counts a crossover agent\'s day once across their narrowed rows', function () {
  const part = function (dept, ans, days, extra) {
    const all = ans + (extra ? extra.ans : 0);
    const t = { totalRung: all, totalMissed: 0, totalAnswered: all, totalUnique: all, tttSeconds: ans * 10,
                rosterAgentCount: 1 + (extra ? 1 : 0), queueOnlyAgentCount: 0,
                ansPerDayAnswered: ans + (extra ? extra.ans : 0), ansPerDayAgentDays: days.length + (extra ? extra.days.length : 0) };
    const ad = { Anna: days };
    const rows = [{ agent: 'Anna', dept: dept, matchedViaRoster: true, queueScoped: true, totalRung: ans, totalMissed: 0,
                    totalAnswered: ans, totalUnique: ans, tttSeconds: ans * 10, daysActive: days.length }];
    if (extra) {
      ad.Bob = extra.days;
      rows.push({ agent: 'Bob', dept: dept, matchedViaRoster: true, queueScoped: true, totalRung: extra.ans, totalMissed: 0,
                  totalAnswered: extra.ans, totalUnique: extra.ans, tttSeconds: 0, daysActive: extra.days.length });
    }
    Object.defineProperty(t, '_activeDaysByAgent', { value: ad, enumerable: false, configurable: true });
    return { meta: { department: dept }, rows: rows, totals: t, qcd: null, csrTransfer: null,
             diagnostics: { rosterWithNoData: [], queueOnlyMatched: [] } };
  };
  // Anna: 40 CSR + 5 Spanish answers on the SAME two days; Bob (CSR only): 20 on one day.
  const a = part('CSR', 40, ['2026-10-01', '2026-10-02'], { ans: 20, days: ['2026-10-01'] });
  const b = part('Spanish', 5, ['2026-10-01', '2026-10-02']);
  const r = hData.call('combineSummaries_', a, [a, b]);
  assert.equal(r.totals.totalAnswered, 65, 'calls still partition and sum');
  assert.equal(r.totals.ansPerDayAnswered, 65);
  assert.equal(r.totals.ansPerDayAgentDays, 3, 'Anna 2 days (not 4) + Bob 1');
  assert.equal(r.totals.ansPerDay, 21.7, '65 / 3 -- not 65 / 5');
  // Different days are both real: one CSR day, one Spanish day = 2 agent-days.
  const c = part('CSR', 40, ['2026-10-01']), d = part('Spanish', 5, ['2026-10-02']);
  assert.equal(hData.call('combineSummaries_', c, [c, d]).totals.ansPerDayAgentDays, 2);
  // A part without the day map (older caller) is left as it was.
  const e = part('CSR', 40, ['2026-10-01']), f = part('Spanish', 5, ['2026-10-01']);
  Object.defineProperty(f.totals, '_activeDaysByAgent', { value: undefined });
  assert.equal(hData.call('combineSummaries_', e, [e, f]).totals.ansPerDayAgentDays, 2, 'no map, no correction');
});

// ── QSV-1 / QSV-2 (cycle 262, scan F2 / F8) ─────────────────────────────────
// QSV-1: a window whose roster rows matched none of the dept's queues used to
// be rolled back as a mapping fault, always. A QUIET window looks the same --
// and a one-day view of a small sub-queue is quiet often -- so the department
// was shown its agents' ALL-QUEUE figures (the scan's repro: Tuesday alone
// 55 rung, Monday-Tuesday 4). It is now rolled back only when it cannot be
// shown quiet: every observed name claimed by some department AND the mapping
// matched within the last four weeks.
// QSV-2: one verdict per window the caller shows, not the current window's
// for the whole fetch.
const QSV_QUEUES = { CSR: ['A_Q_CSR'], Spanish: ['A_Q_Spanish'] };
const csrOnly = function (r) { return JSON.stringify({ A_Q_CSR: { u: r, r: r, m: 0, a: r, t: 60 * r, n: r, mt: '' } }); };
const spanishOnly = function (r) { return JSON.stringify({ A_Q_Spanish: { u: r, r: r, m: 0, a: r, t: 60 * r, n: r, mt: '' } }); };

// `lookback` = the rows a DAL read of the lookback span returns (or a function).
function qsvWorld(opts) {
  opts = opts || {};
  withQueues(opts.queues || QSV_QUEUES);
  hData.state.cache.clear();
  hData.ctx.DEPT_CONFIG_READ_FAILED_ = !!opts.configReadFailed;   // an earlier test's failed read must not leak in
  const reads = [];
  hData.ctx.getAllDepartments_ = opts.noDeptList ? undefined : function () { return Object.keys(opts.queues || QSV_QUEUES); };
  hData.ctx.getDqeReadSource_ = function () { return opts.source || 'sheet'; };
  hData.ctx.reportFreshnessTag_ = function () { return 'tag'; };
  hData.ctx.sheetFetchDqeRows_ = function (from, to) {
    reads.push('sheet ' + from + '..' + to);
    const lb = opts.lookback;
    if (lb === 'throw') throw new Error('Service Spreadsheets timed out');
    return (typeof lb === 'function' ? lb(from, to) : (lb || [])).map(function (r) { return Object.assign({}, r); });
  };
  hData.ctx.neonFetchDqeRows_ = function (from, to, o) {
    reads.push('neon ' + from + '..' + to + ' agents=' + ((o && o.agents) || []).join('+'));
    return opts.neon === undefined ? [] : opts.neon.map(function (r) { return Object.assign({}, r); });
  };
  hData.ctx.neonDqeRowsUsable_ = function (rows) { return !!(rows && rows.length); };
  return reads;
}
function qsvClean() {
  ['getAllDepartments_', 'getDqeReadSource_', 'reportFreshnessTag_', 'sheetFetchDqeRows_', 'neonFetchDqeRows_',
   'neonDqeRowsUsable_'].forEach(function (k) { delete hData.ctx[k]; });
}
const ROSTER = { assessAgents: ['Anna', 'Bea'] };

test('QSV-1: a quiet day keeps its narrowing -- the same day reads the same alone and inside a longer window', function () {
  const monday = srcRow({ date: '2026-07-20', agent: 'Anna', r: 59, u: 59, a: 59, split: JSON.stringify({
    A_Q_CSR: { u: 55, r: 55, m: 0, a: 55, t: 3300, n: 55, mt: '' }, A_Q_Spanish: { u: 4, r: 4, m: 1, a: 3, t: 180, n: 3, mt: '' } }) });
  const tuesday = function () { return srcRow({ date: '2026-07-21', agent: 'Anna', r: 55, u: 55, a: 55, t: 3300, att: 60, split: csrOnly(55) }); };
  // Inside a two-day window Tuesday is narrowed to zero: Monday proves the mapping.
  qsvWorld();
  const both = [Object.assign({}, monday), tuesday()];
  hData.call('applyQueueSplitToRows_', both, 'Spanish', ROSTER);
  assert.deepEqual(both.map(function (r) { return r.totalRung; }), [4, 0]);

  // Alone, Tuesday used to read 55 (rolled back as a "mapping fault").
  const reads = qsvWorld({ lookback: [monday] });
  const alone = [tuesday()];
  const info = hData.call('applyQueueSplitToRows_', alone, 'Spanish', ROSTER);
  assert.equal(alone[0].totalRung, 0, 'the same day, the same figure');
  assert.equal(alone[0].queueScoped, true);
  assert.equal(info.fellOpenUnmatched, false);
  assert.equal(info.quiet, true);
  assert.deepEqual(JSON.parse(JSON.stringify(info.verdicts)), [{ key: 'all', from: '2026-07-21', to: '2026-07-21', state: 'quiet', rows: 1 }]);
  assert.equal(info.applied, 1);
  assert.deepEqual(reads, ['sheet 2026-06-24..2026-07-21'], 'one read of the four weeks ending on the window\'s last day');
  assert.equal(hData.ctx.QS_VERDICT_LOOKBACK_DAYS_, 28);

  // The answer is cached: the next request for that dept and day reads nothing.
  reads.length = 0;
  const again = [tuesday()];
  hData.call('applyQueueSplitToRows_', again, 'Spanish', ROSTER);
  assert.equal(again[0].totalRung, 0);
  assert.deepEqual(reads, []);
  qsvClean();
});

test('QSV-1: a name NO department claims is still a mapping fault -- a renamed queue is not mistaken for a quiet day', function () {
  // Spanish's raw queue was renamed today; the alias list still has the old
  // name, which matched all last week. Zero would be the wrong answer.
  const lastWeek = srcRow({ date: '2026-07-17', agent: 'Anna', r: 4, split: spanishOnly(4) });
  const reads = qsvWorld({ lookback: [lastWeek] });
  const rows = [srcRow({ date: '2026-07-21', agent: 'Anna', r: 9, u: 9, a: 9, split: JSON.stringify({
    A_Q_CSR: { u: 5, r: 5, a: 5 }, A_Q_SpanishLine: { u: 4, r: 4, a: 4 } }) })];
  const info = hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER);
  assert.equal(rows[0].totalRung, 9, 'rolled back to the all-queue figure, as B-1 always did');
  assert.equal(info.fellOpenUnmatched, true);
  assert.equal(info.quiet, false);
  assert.deepEqual(reads, [], 'decided from the config alone: nothing is read');
  qsvClean();
});

test('QSV-1: a mapping that never matched in four weeks is a fault, even when another department claims every name seen', function () {
  // CSR lists A_Q_Spanish as its own; Spanish's own list is wrong. Every name
  // on Spanish's rows is "claimed", so only the lookback can tell.
  const queues = { CSR: ['A_Q_CSR', 'A_Q_Spanish'], Spanish: ['A_Q_SpanishDesk'] };
  const reads = qsvWorld({ queues: queues, lookback: [srcRow({ date: '2026-07-17', agent: 'Anna', r: 4, split: spanishOnly(4) })] });
  const mk = function () { return [srcRow({ date: '2026-07-21', agent: 'Anna', r: 7, split: spanishOnly(7) })]; };
  let rows = mk();
  let info = hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER);
  assert.equal(rows[0].totalRung, 7);
  assert.equal(info.fellOpenUnmatched, true);
  assert.equal(reads.length, 1);
  rows = mk();
  hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER);
  assert.equal(reads.length, 1, '"never matched" is cached too: one read a day, not one a request');
  assert.equal(rows[0].totalRung, 7);
  qsvClean();
});

test('QSV-1: only the dept\'s ROSTER rows prove the mapping live (DATA-1), and anything unknown stays a fall-open', function () {
  const tuesday = function () { return [srcRow({ date: '2026-07-21', agent: 'Anna', r: 55, split: csrOnly(55) })]; };
  // Another department's agent took a Spanish call last week: not evidence.
  qsvWorld({ lookback: [srcRow({ date: '2026-07-17', agent: 'Zed', r: 4, split: spanishOnly(4) })] });
  let rows = tuesday();
  assert.equal(hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER).fellOpenUnmatched, true);
  assert.equal(rows[0].totalRung, 55);
  // The lookback read returned nothing / threw: unknown, rolled back, and NOT cached.
  ['throw', []].forEach(function (lb) {
    const reads = qsvWorld({ lookback: lb });
    rows = tuesday();
    assert.equal(hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER).fellOpenUnmatched, true, String(lb));
    rows = tuesday();
    hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER);
    assert.equal(reads.length, 2, 'an unknown answer is asked again');
  });
  // The department list cannot be read, or the Dept Config read failed (the
  // queue lists are then the seed constants only): nothing can be called "claimed".
  [{ noDeptList: true }, { configReadFailed: true }].forEach(function (o) {
    const reads = qsvWorld(Object.assign({ lookback: [srcRow({ date: '2026-07-17', agent: 'Anna', r: 4, split: spanishOnly(4) })] }, o));
    rows = tuesday();
    assert.equal(hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER).fellOpenUnmatched, true, JSON.stringify(o));
    assert.deepEqual(reads, []);
  });
  hData.ctx.DEPT_CONFIG_READ_FAILED_ = false;
  qsvClean();
});

test('QSV-1: a match in hand proves the mapping live; with none, evidenceSpan makes the answer final', function () {
  const win = [{ from: '2026-07-21', to: '2026-07-21' }];
  const quietDay = function () { return srcRow({ date: '2026-07-21', agent: 'Anna', r: 55, split: csrOnly(55) }); };
  // A match in hand -- on any date, here six weeks back: quiet, with no read.
  // (Matching is today's config against stored names, so one match shows the
  // config works for this roster; a department that began mid-year must not
  // have its empty early months filled with its agents' other-queue calls.)
  let reads = qsvWorld({ lookback: 'throw' });
  let rows = [srcRow({ date: '2026-06-09', agent: 'Bea', r: 4, split: spanishOnly(4) }), quietDay()];
  let info = hData.call('applyQueueSplitToRows_', rows, 'Spanish', Object.assign({ verdictWindows: win }, ROSTER));
  assert.equal(info.quiet, true);
  assert.deepEqual(rows.map(function (r) { return r.totalRung; }), [4, 0]);
  assert.deepEqual(reads, []);
  // No match in hand, and the rows are declared complete for the whole
  // lookback: "not live" is final and nothing is read...
  reads = qsvWorld({ lookback: [srcRow({ date: '2026-07-17', agent: 'Anna', r: 4, split: spanishOnly(4) })] });
  rows = [srcRow({ date: '2026-06-11', agent: 'Bea', r: 9, split: csrOnly(9) }), quietDay()];
  info = hData.call('applyQueueSplitToRows_', rows, 'Spanish',
    Object.assign({ verdictWindows: win, evidenceSpan: { from: '2026-06-01', to: '2026-07-21' } }, ROSTER));
  assert.equal(info.fellOpenUnmatched, true);
  assert.deepEqual(rows.map(function (r) { return r.totalRung; }), [9, 55]);
  assert.deepEqual(reads, []);
  // ...but a span that does not reach back four weeks is not the whole story.
  rows = [quietDay()];
  info = hData.call('applyQueueSplitToRows_', rows, 'Spanish',
    Object.assign({ verdictWindows: win, evidenceSpan: { from: '2026-07-20', to: '2026-07-21' } }, ROSTER));
  assert.equal(info.quiet, true);
  assert.deepEqual(reads, ['sheet 2026-06-24..2026-07-21']);
  qsvClean();
});

test('QSV-1: under DQE_READ_SOURCE=neon the lookback asks Neon for the roster only, and falls back to the sheet', function () {
  const live = [srcRow({ date: '2026-07-17', agent: 'Anna', r: 4, split: spanishOnly(4) })];
  let reads = qsvWorld({ source: 'neon', neon: live, lookback: 'throw' });
  let rows = [srcRow({ date: '2026-07-21', agent: 'Anna', r: 55, split: csrOnly(55) })];
  assert.equal(hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER).quiet, true);
  assert.deepEqual(reads, ['neon 2026-06-24..2026-07-21 agents=Anna+Bea']);
  reads = qsvWorld({ source: 'neon', neon: [], lookback: live });
  rows = [srcRow({ date: '2026-07-21', agent: 'Anna', r: 55, split: csrOnly(55) })];
  assert.equal(hData.call('applyQueueSplitToRows_', rows, 'Spanish', ROSTER).quiet, true);
  assert.deepEqual(reads, ['neon 2026-06-24..2026-07-21 agents=Anna+Bea', 'sheet 2026-06-24..2026-07-21']);
  qsvClean();
});

test('QSV-2: each window the caller shows takes its own verdict -- a renamed queue no longer zeroes the prior window', function () {
  // The alias list holds the NEW raw name only. Before, the current window's
  // "matched" verdict narrowed the prior window (old name) to zero.
  const queues = { CSR: ['A_Q_CSR'], Spanish: ['A_Q_SpanishNew'] };
  qsvWorld({ queues: queues, lookback: [] });
  const oldName = function (date, r) { return srcRow({ date: date, agent: 'Anna', r: r, u: r, a: r, t: 60 * r, att: 60, split: spanishOnly(r) }); };
  const newName = function (date, r) { return srcRow({ date: date, agent: 'Anna', r: r, u: r, a: r, split: JSON.stringify({ A_Q_SpanishNew: { u: r, r: r, a: r, t: 60 * r, n: r } }) }); };
  const rows = [oldName('2026-07-13', 6), oldName('2026-07-14', 7), newName('2026-07-20', 8), newName('2026-07-21', 9)];
  const windows = [{ from: '2026-07-20', to: '2026-07-21' }, { from: '2026-07-13', to: '2026-07-14' }];
  const info = hData.call('applyQueueSplitToRows_', rows, 'Spanish', Object.assign({ verdictWindows: windows }, ROSTER));
  assert.deepEqual(rows.map(function (r) { return r.totalRung; }), [6, 7, 8, 9], 'prior: all-queue (was 0, 0); current: narrowed');
  assert.deepEqual(rows.map(function (r) { return !!r.queueScoped; }), [false, false, true, true]);
  assert.equal(rows[0].attSec, 60, 'restored exactly');
  assert.equal(info.fellOpenUnmatched, false, 'the published verdict is the SHOWN window\'s');
  assert.deepEqual(JSON.parse(JSON.stringify(info.verdicts)).map(function (v) { return [v.key, v.state, v.rows]; }),
    [['w0', 'narrowed', 2], ['w1', 'fellOpen', 2]]);
  assert.equal(info.applied, 2);
  assert.deepEqual(Object.keys(info.dates).sort(), ['2026-07-20', '2026-07-21'], 'split coverage names only what stayed narrowed');
  assert.deepEqual(JSON.parse(JSON.stringify(info.unmatchedQueues)), ['A_Q_Spanish']);

  // The other way round: the SHOWN window fell open. Everything on screen then
  // shares its all-queue basis (as before QSV-2), so the figure is never
  // compared with a prior on a different one.
  const mixed = function (date, r) { return srcRow({ date: date, agent: 'Anna', r: r + 10, u: r + 10, a: r + 10, split: JSON.stringify({ A_Q_SpanishNew: { u: r, r: r, a: r }, A_Q_CSR: { u: 10, r: 10, a: 10 } }) }); };
  const rows2 = [mixed('2026-07-13', 6), oldName('2026-07-21', 9), mixed('2026-05-05', 2)];
  const info2 = hData.call('applyQueueSplitToRows_', rows2, 'Spanish', Object.assign({ verdictWindows: windows }, ROSTER));
  assert.equal(info2.fellOpenUnmatched, true);
  assert.deepEqual(rows2.map(function (r) { return r.totalRung; }), [16, 9, 12], 'prior and trend rolled back with it (alone they would read 6 and 2)');
  assert.equal(info2.applied, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(info2.verdicts)).map(function (v) { return [v.key, v.state, !!v.byShown]; }),
    [['w0', 'fellOpen', false], ['w1', 'fellOpen', true], ['m2026-05', 'fellOpen', true]]);
  // A shown window with no row at all is still reported, first.
  const info3 = hData.call('applyQueueSplitToRows_', [oldName('2026-07-13', 6)], 'Spanish', Object.assign({ verdictWindows: windows }, ROSTER));
  assert.deepEqual(JSON.parse(JSON.stringify(info3.verdicts)).map(function (v) { return [v.key, v.state]; }), [['w0', 'none'], ['w1', 'fellOpen']]);
  assert.equal(info3.fellOpenUnmatched, false);
  qsvClean();
});

test('QSV-2: rows outside every shown window are judged per calendar month (the monthly trend)', function () {
  const queues = { CSR: ['A_Q_CSR'], Spanish: ['A_Q_SpanishNew'] };
  const reads = qsvWorld({ queues: queues, lookback: 'throw' });
  const row = function (date, name, r) { return srcRow({ date: date, agent: 'Anna', r: r, u: r, a: r, split: JSON.stringify({ [name]: { u: r, r: r, a: r, t: r, n: r } }) }); };
  const rows = [row('2026-04-10', 'A_Q_Spanish', 3), row('2026-04-28', 'A_Q_Spanish', 4),     // old name: fault
                row('2026-05-05', 'A_Q_Spanish', 5), row('2026-05-20', 'A_Q_SpanishNew', 6),  // the month of the rename: matched
                row('2026-06-10', 'A_Q_CSR', 7),                                               // quiet June, May proves it live
                row('2026-07-21', 'A_Q_SpanishNew', 8)];                                       // the shown window
  const info = hData.call('applyQueueSplitToRows_', rows, 'Spanish', Object.assign({
    verdictWindows: [{ from: '2026-07-21', to: '2026-07-21' }], evidenceSpan: { from: '2026-04-01', to: '2026-07-21' } }, ROSTER));
  assert.deepEqual(rows.map(function (r) { return r.totalRung; }), [3, 4, 0, 6, 0, 8]);
  assert.deepEqual(JSON.parse(JSON.stringify(info.verdicts)).map(function (v) { return [v.key, v.state]; }),
    [['w0', 'narrowed'], ['m2026-04', 'fellOpen'], ['m2026-05', 'narrowed'], ['m2026-06', 'quiet']]);
  assert.deepEqual(reads, [], 'a calendar month holds its own four-week lookback: nothing is read');
  // verdictFromIso (NUM-4: one span decides for the whole set) is unchanged when no window is named.
  const legacy = [row('2026-04-10', 'A_Q_Spanish', 3), row('2026-07-21', 'A_Q_SpanishNew', 8)];
  const li = hData.call('applyQueueSplitToRows_', legacy, 'Spanish', Object.assign({ verdictFromIso: '2026-07-01' }, ROSTER));
  assert.deepEqual(legacy.map(function (r) { return r.totalRung; }), [0, 8]);
  assert.deepEqual(JSON.parse(JSON.stringify(li.verdicts)).map(function (v) { return [v.key, v.state]; }), [['all', 'narrowed']]);
  // Malformed windows are ignored, not half-applied.
  assert.equal(hData.call('qsVerdictWindows_', { verdictWindows: [{ from: '', to: '2026-07-21' }, { from: '2026-07-22', to: '2026-07-21' }] }), null);
  assert.equal(hData.call('qsIsoShift_', '2026-03-01', -27), '2026-02-02');
  qsvClean();
});

test('QSV-1: the one-day readers that pass no window (the daily alert, the digest, the agent-day header) get the same rule', function () {
  const live = [srcRow({ date: '2026-07-17', agent: 'Anna', r: 4, split: spanishOnly(4) })];
  // queueSplitNarrowedCopy_ (the alert engine's and the digest's entry): the
  // rows ARE the roster rows, so the lookback reads the roster itself.
  let reads = qsvWorld({ source: 'neon', neon: live });
  hData.ctx.getRosterForDepartment_ = function () { return { names: ['Anna', 'Bea'] }; };
  const shared = [srcRow({ date: '2026-07-21', agent: 'Anna', r: 55, split: csrOnly(55) })];
  const copy = hData.call('queueSplitNarrowedCopy_', shared, 'Spanish');
  assert.equal(copy.rows[0].totalRung, 0, 'the alert threshold is judged on the figure the dashboard shows');
  assert.equal(shared[0].totalRung, 55, 'the shared array is untouched');
  assert.equal(copy.info.quiet, true);
  assert.deepEqual(reads, ['neon 2026-06-24..2026-07-21 agents=Anna+Bea']);
  // applyQueueSplitToRows_ with no evidence option (the agent-day header).
  reads = qsvWorld({ lookback: live });
  const one = [srcRow({ date: '2026-07-21', agent: 'Anna', r: 55, split: csrOnly(55) })];
  assert.equal(hData.call('applyQueueSplitToRows_', one, 'Spanish', { narrowSlots: true }).quiet, true);
  assert.equal(one[0].totalRung, 0);
  delete hData.ctx.getRosterForDepartment_;
  qsvClean();
  // Every reader that names windows or a span does so with the rows it really holds.
  const fs = require('fs'), path = require('path');
  const D = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
  const src = function (f) { return fs.readFileSync(path.join(D, f), 'utf8'); };
  assert.match(src('MissedCallsReport.gs'), /narrowSlots: true, assessAgents: roster\.names,\s*evidenceSpan: \{ from: from, to: to \} \}\)/);
  assert.match(src('CompanyOverview.gs'), /queueSplitNarrowedCopy_\(deptRows, d, \{ evidenceSpan: \{ from: trendStartIso, to: '9999-12-31' \} \}\)/);
  assert.match(src('Util.gs'), /applyQueueSplitToRows_\(rows, dept, \{ assessAgents: roster\.names, evidenceSpan: \{ from: from, to: to \} \}\)/);
});

test('QSV: every cached surface that narrows keys on the rules version, so a rule change re-keys `dept` payloads only', function () {
  enableQueueScope_();
  assert.equal(hData.call('queueSplitCacheTag_'), 'dept-q' + hData.ctx.QUEUE_SPLIT_RULES_VERSION_);
  assert.equal(hData.ctx.QUEUE_SPLIT_RULES_VERSION_, 2, 'QSV-1 / QSV-2 changed which windows are narrowed: bump this when that changes again');
  hData.ctx.PropertiesService.getScriptProperties().setProperty('QUEUE_SPLIT_SCOPE', 'off');
  assert.equal(hData.call('queueSplitCacheTag_'), 'off', 'off payloads did not change, and neither do their keys');
  const fs = require('fs'), path = require('path');
  const D = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
  // A cache key built from the bare scope would keep serving pre-change figures
  // for the TTL. These are the files that cache a narrowed payload.
  ['Data.gs', 'IndividualReport.gs', 'InsightsReport.gs', 'MissedCallsReport.gs', 'CompanyOverview.gs', 'AgentHome.gs', 'Util.gs']
    .forEach(function (f) {
      const src = fs.readFileSync(path.join(D, f), 'utf8');
      assert.match(src, /queueSplitCacheTag_\(\)/, f + ' keys its cache on queueSplitCacheTag_()');
      const bare = src.split('\n').filter(function (l) {
        // (Util.gs reads the bare scope once, to decide WHETHER to narrow; its key uses the tag.)
        return /getQueueSplitScope_\(\) : 'off'/.test(l) && /(Key|tag|qs|qsScope)\b.*=/.test(l)
          && !(f === 'Util.gs' && /const qsScope = \(typeof getQueueSplitScope_/.test(l));
      });
      assert.deepEqual(bare, [], f + ' still builds a key from the bare scope: ' + bare.join(' | '));
    });
});

// QSV-5 (FO-262-35, owner 2026-12-24): when does a narrowed report put
// all-queue figures beside its narrowed ones? Only in the QSV-2 case.
test('QSV-5: a mixed basis is a narrowed shown window beside a prior window or trend month that fell open by itself', function () {
  const mix = function (verdicts) { const r = hData.call('qsMixedBasis_', { verdicts: verdicts }); return r ? JSON.parse(JSON.stringify(r)) : null; };
  const v = function (key, state, byShown) { return { key: key, state: state, byShown: !!byShown }; };
  assert.equal(mix([]), null);
  assert.equal(mix([v('w0', 'narrowed'), v('w1', 'narrowed'), v('m2026-05', 'quiet')]), null, 'nothing fell open');
  assert.deepEqual(mix([v('w0', 'narrowed'), v('w1', 'fellOpen')]), { prior: true, months: [] });
  assert.deepEqual(mix([v('w0', 'quiet'), v('w1', 'narrowed'), v('m2026-05', 'fellOpen'), v('m2026-04', 'fellOpen')]),
    { prior: false, months: ['2026-04', '2026-05'] }, 'a quiet shown window is still narrowed; months come back in order');
  assert.equal(mix([v('w0', 'fellOpen'), v('w1', 'fellOpen', true), v('m2026-05', 'fellOpen', true)]), null,
    'the shown window fell open: everything is all-queue together, which is consistent');
  assert.equal(mix([v('w0', 'none'), v('w1', 'fellOpen')]), null, 'nothing narrowed on screen to compare against');
  assert.equal(mix([v('all', 'narrowed')]), null, 'a single-verdict reader has no second window');

  // And from the real helper: the QSV-2 renamed-queue fixture.
  const queues = { CSR: ['A_Q_CSR'], Spanish: ['A_Q_SpanishNew'] };
  qsvWorld({ queues: queues, lookback: [] });
  const row = function (date, name, r) { return srcRow({ date: date, agent: 'Anna', r: r, u: r, a: r, split: JSON.stringify({ [name]: { u: r, r: r, a: r } }) }); };
  const info = hData.call('applyQueueSplitToRows_',
    [row('2026-04-10', 'A_Q_Spanish', 3), row('2026-07-14', 'A_Q_Spanish', 7), row('2026-07-21', 'A_Q_SpanishNew', 9)], 'Spanish',
    Object.assign({ verdictWindows: [{ from: '2026-07-21', to: '2026-07-21' }, { from: '2026-07-14', to: '2026-07-14' }] }, ROSTER));
  assert.deepEqual(JSON.parse(JSON.stringify(hData.call('qsMixedBasis_', info))), { prior: true, months: ['2026-04'] });
  qsvClean();
});

