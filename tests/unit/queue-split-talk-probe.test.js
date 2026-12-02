'use strict';

// F41-0 (owner 2026-12-02): the read-only sizing of "talk follows the answer"
// for the per-queue split (DQE col AI). The build's own probe mode
// (opts.splitProbe) hands back each agent's legs and talk without writing
// anything; diagnoseQueueSplitTalk compares today's rule (the build's
// dqeQueueSplitForAgent_) with the alternative.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const h = loadGas({ project: 'cdr-import', files: ['autoImport.js', 'buildDQEHistoricalData.js', 'queueSplitTalkProbe.js'] });
h.ctx.writeDQERowsToNeon = function () { throw new Error('probe must not mirror'); };
const plain = (v) => JSON.parse(JSON.stringify(v));

function rawRow(o) {
  const r = new Array(44).fill('');
  r[0] = o.callId; r[1] = String(o.legId); r[2] = o.start; r[5] = 'Incoming'; r[6] = o.talk || '';
  r[8] = o.caller || ''; r[11] = o.calleeName || ''; r[14] = o.parentCall || '';
  r[22] = o.callerId || ''; if (o.answered) r[25] = 'Answered'; if (o.missed) r[23] = 'Missed';
  return r;
}
const D = '07/15/2026 ';
// P1: rang Anna on Spanish at 7:00 (missed), then on CSR at 7:01 (answered); 6 min of talk.
// P2: an ordinary CSR call, answered, 3 min.
const LEGS = [
  rawRow({ callId: 'P1', legId: 0, start: D + '7:00:00', talk: '0:06:00', calleeName: 'Anna', parentCall: 'N/A' }),
  rawRow({ callId: 'P2', legId: 0, start: D + '7:10:00', talk: '0:03:00', calleeName: 'Anna', parentCall: 'N/A' }),
  rawRow({ callId: 'S1', legId: 0, start: D + '7:00:00', caller: 'CallQueue(103)', calleeName: 'Anna', parentCall: 'P1', callerId: 'A_Q_Spanish', missed: true }),
  rawRow({ callId: 'C1', legId: 0, start: D + '7:01:00', caller: 'CallQueue(103)', calleeName: 'Anna', parentCall: 'P1', callerId: 'A_Q_CSR', answered: true }),
  rawRow({ callId: 'C2', legId: 0, start: D + '7:10:00', caller: 'CallQueue(103)', calleeName: 'Anna', parentCall: 'P2', callerId: 'A_Q_CSR', answered: true }),
];
const HEADER = new Array(44).fill('H');

test('F41-0 probe mode: the build hands back legs + talk and writes NOTHING, even for a date already built', function () {
  const dqeGrid = [new Array(37).fill(''), ['July 2026', '7/15/2026', 'Someone'].concat(new Array(34).fill(''))];
  const ss = makeFakeSpreadsheet({ sheets: {
    'Raw Data': [HEADER].concat(LEGS),
    'DQE Historical Data': dqeGrid,
    'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 103'] }),
    'Pipeline Health': [['When', 'Step', 'Status', 'Rows', 'Ms', 'Notes']],
  } });
  const before = JSON.stringify(ss._sheet('DQE Historical Data')._data);
  const probe = {};
  h.fn('buildDQEHistoricalData')(ss._sheet('Raw Data'), ss._sheet('DQE Historical Data'),
    { expectedDate: new Date(2026, 6, 15, 12), splitProbe: probe });
  assert.equal(probe.callDate, '07/15/2026');
  const anna = plain(probe.agents).filter((a) => a.agent === 'Anna')[0];
  assert.ok(anna, 'the agent came back');
  assert.equal(anna.legs.length, 3);
  assert.deepEqual(anna.talk, { P1: 360, P2: 180 });
  assert.equal(JSON.stringify(ss._sheet('DQE Historical Data')._data), before, 'the DQE sheet is untouched (the dup guard did not stop it, nothing was appended)');
  assert.equal(ss._sheet('Pipeline Health')._data.length, 1, 'no Pipeline Health row');
  assert.equal(ss._sheet('Build Ledger'), null, 'no ledger row');
});

test('F41-0 compare: an overflow call\'s talk moves to the queue that answered; an ordinary call stays', function () {
  const legs = [
    { queueName: 'A_Q_Spanish', parentCallId: 'P1', answered: false, missed: true, startPST: 25200 },
    { queueName: 'A_Q_CSR', parentCallId: 'P1', answered: true, missed: false, startPST: 25260 },
    { queueName: 'A_Q_CSR', parentCallId: 'P2', answered: true, missed: false, startPST: 25800 },
    { queueName: 'A_Q_Spanish', parentCallId: 'P3', answered: false, missed: true, startPST: 26000 },   // never answered: stays
  ];
  const c = plain(h.fn('qsTalkCompare_')(legs, { P1: 360, P2: 180, P3: 30 }));
  assert.deepEqual([c.cur.A_Q_Spanish.t, c.cur.A_Q_Spanish.a, c.cur.A_Q_CSR.t, c.cur.A_Q_CSR.a], [390, 0, 180, 2], 'today: Spanish holds the talk, CSR the answers');
  assert.deepEqual(c.alt, { A_Q_CSR: { t: 540, n: 2 }, A_Q_Spanish: { t: 30, n: 1 } });
  assert.deepEqual(c.moved, [{ pid: 'P1', from: 'A_Q_Spanish', to: 'A_Q_CSR', sec: 360 }]);
  assert.equal(c.talkParents, 3);
  const agg = plain(h.fn('qsTalkAggregate_')([c, c]));
  assert.deepEqual([agg.totals.moved, agg.totals.movedSec, agg.totals.talkParents], [2, 720, 6]);
  assert.deepEqual([agg.byQueue.A_Q_Spanish.outCalls, agg.byQueue.A_Q_CSR.inCalls, agg.byQueue.A_Q_CSR.altSec], [2, 2, 1080]);
});

test('F41-0 tool: runs each held Call_Legs tab through the build\'s probe and reports what would move, writing nothing', function () {
  const src = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-07-15': [HEADER].concat(LEGS), Notes: [['x']] } });
  const tgt = makeFakeSpreadsheet({ id: 'tgt', sheets: {
    'DQE Historical Data': [new Array(37).fill('')],
    'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 103'] }),
  } });
  h.state.spreadsheet = src;
  h.state.spreadsheetsById = { tgt: tgt };
  h.state.props = { TARGET_SS_ID: 'tgt' };
  const logs = [];
  const real = h.ctx.Logger.log;
  h.ctx.Logger.log = function () { logs.push(Array.prototype.join.call(arguments, ' ')); };
  let out;
  try { out = plain(h.call('diagnoseQueueSplitTalk')); } finally { h.ctx.Logger.log = real; }
  assert.deepEqual(out.days, ['2026-07-15']);
  assert.deepEqual([out.totals.moved, out.totals.talkParents, out.totals.movedSec], [1, 2, 360]);
  assert.equal(out.byQueue.A_Q_Spanish.outCalls, 1);
  assert.ok(logs.some((l) => /VERDICT: %s of %s talk-bearing calls/.test(l)), 'the verdict line is logged');
  assert.equal(tgt._sheet('DQE Historical Data')._data.length, 1, 'nothing written to DQE');
  assert.equal(tgt._sheet('Build Ledger'), null);
});
