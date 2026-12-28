'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');

// buildInboundCallRecords_ is pure (no Apps Script globals), so we load just
// the one cdr-import file. The scenarios below are the real Raw Data shapes
// from the sample calls (caller names/numbers swapped to equivalents).
const h = loadGas({ project: 'cdr-import', files: ['inboundCalls.js'] });

// Build a 44-wide Raw Data leg row from named fields (indices per IC_COL).
function leg(o) {
  const r = new Array(44).fill('');
  r[0] = o.callId; r[1] = o.legId; r[2] = o.start; r[3] = o.connected || ''; r[4] = o.stop || '';
  r[5] = o.direction; r[6] = o.talk || '0:00:00'; r[7] = o.callTime || '0:00:00';
  r[8] = o.caller; r[9] = o.callerName || ''; r[10] = o.callee; r[11] = o.calleeName || '';
  r[14] = o.parent || 'N/A'; r[15] = o.to || 'N/A'; r[16] = o.dialIn || 'N/A';
  r[23] = o.missed || '-'; r[24] = o.abandoned || '-'; r[25] = o.answered || '-';
  r[32] = o.holdDur || '0:00:00'; r[33] = o.calleeDisc || 'N/A'; r[34] = o.callerDisc || 'N/A';
  r[36] = o.dept || 'N/A';
  return r;
}
function build(rows) { return h.call('buildInboundCallRecords_', rows); }
function rec(records, callId) { return records.filter(r => r.callId === String(callId))[0]; }

test('abandoned IN QUEUE while held: abandonedOnHold is independent of answered', function () {
  // Caller was parked (hold duration on the queue leg) and hung up
  // while held WITHOUT ever being answered -- disposition stays
  // 'abandoned' but the on-hold flag + hold seconds must still be
  // captured (the icIsTrue_ check at the abandoned-on-hold site is
  // deliberately independent of `answered`).
  const recs = build([
    leg({ callId: '770001', legId: 1, start: '06/04/2026 11:00:00', stop: '06/04/2026 11:00:20', direction: 'Incoming', caller: '12145550000', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '770001', legId: 2, start: '06/04/2026 11:00:20', stop: '06/04/2026 11:03:45', direction: 'Incoming', caller: '12145550000', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned', holdDur: '0:02:10', callerDisc: 'TRUE' }),
  ]);
  assert.equal(recs.length, 1);
  const r = rec(recs, '770001');
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'queue');
  assert.equal(r.abandonedOnHold, true);
  assert.equal(r.holdSeconds, 130);
  assert.equal(r.entryQueue, 'A_Q_CSR');
});

test('abandoned in queue (THOMAS -> A_Q_Intake)', function () {
  const recs = build([
    leg({ callId: '668970', legId: 1, start: '06/04/2026 10:36:07', stop: '06/04/2026 10:36:25', direction: 'Incoming', caller: '12159998888', callerName: 'THOMAS', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '668970', legId: 2, start: '06/04/2026 10:36:25', stop: '06/04/2026 10:37:06', direction: 'Incoming', caller: '12159998888', callee: '9999', calleeName: 'Normal Call Menu - New', dialIn: '19722281820' }),
    leg({ callId: '668970', legId: 3, start: '06/04/2026 10:37:06', stop: '06/04/2026 10:38:24', direction: 'Incoming', caller: '12159998888', callee: '108', calleeName: 'A_Q_Intake', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  assert.equal(recs.length, 1);
  const r = rec(recs, '668970');
  assert.equal(r.callerNumber, '+12159998888');
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'queue');
  assert.equal(r.entryQueue, 'A_Q_Intake');
  assert.equal(r.numQueues, 1);
  assert.equal(r.numTransfers, 0);
  assert.equal(r.dialIn, '19722281820');
  assert.equal(r.abandonedOnHold, false);
  assert.equal(r.callDate, '2026-06-04');
});

test('abandoned in IVR menu (EMILY) -> abandon_stage=ivr, no queue', function () {
  const recs = build([
    leg({ callId: '645993', legId: 1, start: '06/04/2026 05:41:26', stop: '06/04/2026 05:41:43', direction: 'Incoming', caller: '14047772222', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '645993', legId: 2, start: '06/04/2026 05:41:43', stop: '06/04/2026 05:42:27', direction: 'Incoming', caller: '14047772222', callee: '9999', calleeName: 'Normal Call Menu - New', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  const r = rec(recs, '645993');
  assert.equal(r.callerNumber, '+14047772222');
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'ivr');
  assert.equal(r.entryQueue, null);
  assert.equal(r.numQueues, 0);
});

test('answered THEN abandoned-on-hold (19482229999, held 6:33)', function () {
  const recs = build([
    leg({ callId: '689774', legId: 1, start: '06/04/2026 14:22:00', stop: '06/04/2026 14:22:16', direction: 'Incoming', caller: '19482229999', callee: '999', calleeName: 'Introduction - New', dialIn: '18668646332' }),
    leg({ callId: '689774', legId: 2, start: '06/04/2026 14:22:16', stop: '06/04/2026 14:22:49', direction: 'Incoming', caller: '19482229999', callee: '9999', calleeName: 'Normal Call Menu - New', dialIn: '18668646332' }),
    leg({ callId: '689774', legId: 3, start: '06/04/2026 14:22:49', stop: '06/04/2026 14:23:06', direction: 'Incoming', caller: '19482229999', callee: '103', calleeName: 'A_Q_CSR', dialIn: '18668646332' }),
    leg({ callId: '689774', legId: 4, start: '06/04/2026 14:23:06', connected: '06/04/2026 14:23:06', stop: '06/04/2026 14:31:35', direction: 'Incoming', talk: '0:08:28', caller: '19482229999', callee: '352', calleeName: 'Daniel (Dishant) Sahani', answered: 'Answered', holdDur: '0:06:33', callerDisc: 'TRUE', dialIn: '18668646332', dept: 'Customer Success' }),
    // CallForking satellite (Parent links back) -- must NOT create a 2nd record.
    leg({ callId: '689878', legId: 2, parent: '689774', start: '06/04/2026 14:23:04', direction: 'Internal', caller: 'CallQueue (103)', callee: '352', calleeName: 'Daniel (Dishant) Sahani', answered: 'Answered' }),
  ]);
  assert.equal(recs.length, 1, 'forking satellite folds into the one root call');
  const r = rec(recs, '689774');
  assert.equal(r.callerNumber, '+19482229999');
  assert.equal(r.disposition, 'answered');
  assert.equal(r.abandonedOnHold, true);     // answered AND dropped on hold
  assert.equal(r.holdSeconds, 393);          // 6:33
  assert.equal(r.entryQueue, 'A_Q_CSR');
  assert.equal(r.numQueues, 1);
  assert.equal(r.finalDept, 'Customer Success');
  assert.equal(r.waitSeconds, 66);           // 14:22:00 -> 14:23:06
});

test('multi-queue bounce / transfer (Ida): num_queues=3, num_transfers=2', function () {
  const recs = build([
    leg({ callId: '672942', legId: 1, start: '06/04/2026 11:18:57', stop: '06/04/2026 11:19:14', direction: 'Incoming', caller: '12107773333', callee: '999', calleeName: 'Introduction - New', dialIn: '18668646332' }),
    leg({ callId: '672942', legId: 3, start: '06/04/2026 11:20:01', stop: '06/04/2026 11:20:07', direction: 'Incoming', caller: '12107773333', callee: '114', calleeName: 'A_Q_Resupply', dialIn: '18668646332' }),
    leg({ callId: '672942', legId: 6, start: '06/04/2026 11:20:45', stop: '06/04/2026 11:21:15', direction: 'Incoming', caller: '12107773333', callee: '183', calleeName: 'A_Q_Manual_Mobility', dialIn: '18668646332' }),
    leg({ callId: '672942', legId: 9, start: '06/04/2026 11:26:50', stop: '06/04/2026 11:27:02', direction: 'Incoming', caller: '12107773333', callee: '167', calleeName: 'A_Q_PowerChairs', dialIn: '18668646332' }),
    leg({ callId: '672942', legId: 10, start: '06/04/2026 11:27:02', connected: '06/04/2026 11:27:02', stop: '06/04/2026 11:30:23', direction: 'Incoming', talk: '0:03:21', caller: '12107773333', callee: '140', calleeName: 'Sally (Sanahanbi) Devi', answered: 'Answered', dialIn: '18668646332', dept: 'Patient Intake - Power Mobility' }),
  ]);
  const r = rec(recs, '672942');
  assert.equal(r.disposition, 'answered');
  assert.equal(r.numQueues, 3);
  assert.equal(r.numTransfers, 2);
  assert.equal(r.entryQueue, 'A_Q_Resupply');
  assert.equal(r.finalQueue, 'A_Q_PowerChairs');
  assert.equal(r.callerNumber, '+12107773333');
});

test('re-ring same agent N times = ONE abandoned record (Rita)', function () {
  const fork = (cid) => leg({ callId: cid, legId: 1, parent: '658622', start: '06/04/2026 08:53:29', direction: 'Internal', caller: '103', callerName: 'Rita Grant', callee: '352', calleeName: 'Daniel (Dishant) Sahani', missed: 'Missed' });
  const recs = build([
    leg({ callId: '658622', legId: 1, start: '06/04/2026 08:52:40', stop: '06/04/2026 08:52:57', direction: 'Incoming', caller: '12148886666', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '658622', legId: 2, start: '06/04/2026 08:52:57', stop: '06/04/2026 08:53:29', direction: 'Incoming', caller: '12148886666', callee: '9999', calleeName: 'Normal Call Menu - New', dialIn: '19722281820' }),
    leg({ callId: '658622', legId: 3, start: '06/04/2026 08:53:29', stop: '06/04/2026 08:55:09', direction: 'Incoming', caller: '12148886666', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
    fork('658733'), fork('658776'), fork('658794'), fork('658824'),
  ]);
  assert.equal(recs.length, 1);
  const r = rec(recs, '658622');
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'queue');
  assert.equal(r.callerNumber, '+12148886666');
  assert.equal(r.numQueues, 1);
});

test('outbound call produces NO inbound record', function () {
  const recs = build([
    leg({ callId: '694041', legId: 1, start: '06/04/2026 15:09:14', connected: '06/04/2026 15:09:14', stop: '06/04/2026 15:09:24', direction: 'Outgoing', talk: '0:00:09', caller: '338', callerName: 'Priscila (Priti) Singh', callee: '+18006240756', answered: 'Answered', callerDisc: 'TRUE' }),
    leg({ callId: '694041', legId: 2, start: '06/04/2026 15:09:14', direction: 'Internal', caller: '338', callee: 'CallRecording' }),
  ]);
  assert.equal(recs.length, 0);
});

test('inline SQL escapers neutralize quotes + coerce ints/hash', function () {
  // Free-text fields (e.g. final_dept) are single-quote escaped; ints/hash
  // are validated -- so the inline insert is injection-safe.
  assert.equal(h.call('icSqlStr_', "Intake - O'Brien (Complex)"), "'Intake - O''Brien (Complex)'");
  assert.equal(h.call('icSqlStr_', null), 'NULL');
  assert.equal(h.call('icSqlStr_', ''), 'NULL');
  assert.equal(h.call('icSqlStr_', "x'); DROP TABLE inbound_calls;--"), "'x''); DROP TABLE inbound_calls;--'");
  // S2C-4 (broad-scan 2026-09-23): NUL is stripped (Postgres rejects it in a
  // text literal, failing the whole date's batch), as neonSqlLit_ does.
  assert.equal(h.call('icSqlStr_', 'Ann\u0000a'), "'Anna'");
  assert.equal(h.call('icSqlInt_', 393), '393');
  assert.equal(h.call('icSqlInt_', null), 'NULL');
  assert.equal(h.call('icSqlInt_', 'notnum'), 'NULL');
  assert.equal(h.call('icSqlHash_', 'a'.repeat(64)), "'" + 'a'.repeat(64) + "'");
  assert.equal(h.call('icSqlHash_', "x'; --"), 'NULL');   // non-hex -> NULL, never inlined
  assert.equal(h.call('icSqlHash_', null), 'NULL');
});

test('anonymous inbound caller -> recorded with null caller number', function () {
  const recs = build([
    leg({ callId: '700001', legId: 1, start: '06/04/2026 09:00:00', stop: '06/04/2026 09:00:30', direction: 'Incoming', caller: 'Anonymous', callee: '103', calleeName: 'A_Q_CSR', dialIn: '18668646332', missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  assert.equal(recs.length, 1);
  const r = rec(recs, '700001');
  assert.equal(r.callerNumber, null);
  assert.equal(r.disposition, 'abandoned');
});

// -- Journey extension (call_start + leg-by-leg path) -------------------------

test('journey: callStart + ordered events with kinds, durations, and flags', function () {
  const recs = build([
    leg({ callId: '810001', legId: 1, start: '06/04/2026 10:36:07', stop: '06/04/2026 10:36:25', direction: 'Incoming', caller: '12159998888', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '810001', legId: 2, start: '06/04/2026 10:36:25', stop: '06/04/2026 10:38:20', direction: 'Incoming', caller: '12159998888', callee: '108', calleeName: 'A_Q_Intake', dialIn: '19722281820' }),
    leg({ callId: '810001', legId: 3, start: '06/04/2026 10:37:02', stop: '06/04/2026 10:37:14', direction: 'Incoming', caller: '12159998888', callee: '201', calleeName: 'Anna Smith', dialIn: '19722281820', missed: 'Missed', parent: '810001' }),
    leg({ callId: '810001', legId: 4, start: '06/04/2026 10:38:20', connected: '06/04/2026 10:38:24', stop: '06/04/2026 10:42:36', direction: 'Incoming', caller: '12159998888', callee: '202', calleeName: 'Ben Lee', dialIn: '19722281820', talk: '0:04:12', answered: 'Answered', holdDur: '0:02:10', dept: 'Intake' }),
  ]);
  assert.equal(recs.length, 1);
  const r = rec(recs, '810001');
  assert.equal(r.callStart, '10:36:07');
  assert.equal(r.journey.length, 4);
  // Ordered by leg start; kinds classify queue vs answered vs other legs.
  // (joined-string compare: vm-realm arrays fail deepStrictEqual on prototype)
  assert.equal(r.journey.map(e => e.kind).join(','), 'leg,queue,leg,answer');
  assert.equal(r.journey[1].name, 'A_Q_Intake');
  assert.equal(r.journey[1].secs, 115);
  assert.equal(r.journey[2].name, 'Anna Smith');
  assert.equal(r.journey[2].missed, true);
  assert.equal(r.journey[3].name, 'Ben Lee');
  assert.equal(r.journey[3].talk, 252);
  assert.equal(r.journey[3].hold, 130);
  assert.equal(r.journey[3].t, '10:38:20');
});

test('journey: phone-looking callee names are masked (no raw numbers in Neon)', function () {
  const recs = build([
    leg({ callId: '810002', legId: 1, start: '06/04/2026 11:00:00', stop: '06/04/2026 11:00:20', direction: 'Incoming', caller: '12145550000', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820' }),
    leg({ callId: '810002', legId: 2, start: '06/04/2026 11:00:20', stop: '06/04/2026 11:01:00', direction: 'Outgoing', caller: '103', callee: '+18005551234', calleeName: '+1 (800) 555-1234', missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  const r = rec(recs, '810002');
  assert.equal(r.journey[1].name, '(external number)');
  assert.equal(r.journey[1].abandoned, true);
});

test('journey: event count is capped', function () {
  const legs = [];
  for (let i = 0; i < 60; i++) {
    legs.push(leg({ callId: '810003', legId: i + 1,
      start: '06/04/2026 09:00:' + String(i).padStart(2, '0'),
      stop: '06/04/2026 09:01:00', direction: 'Incoming',
      caller: '12145550000', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820' }));
  }
  const r = rec(build(legs), '810003');
  assert.equal(r.journey.length, 40);   // IC_JOURNEY_MAX_EVENTS
});

test('size-aware SQL chunking: batches respect the char budget; oversize tuple stands alone', function () {
  const chunk = (tuples, budget) => h.call('icChunkTuplesByChars_', tuples, budget);

  // Mixed sizes: budget forces a flush before the big tuple.
  const small = '(' + 'a'.repeat(8) + ')';     // 10 chars
  const big   = '(' + 'b'.repeat(58) + ')';    // 60 chars
  const batches = chunk([small, small, big, small], 30);
  assert.equal(batches.length, 3);
  assert.equal(batches[0].length, 2, 'two smalls fit in one 30-char batch');
  assert.equal(batches[1].length, 1, 'oversize tuple gets its own batch');
  assert.equal(batches[1][0], big);
  assert.equal(batches[2].length, 1, 'trailing small flushes as the final batch');

  // Every batch's joined length stays within budget (except a lone
  // oversize tuple, which cannot be split).
  const uniform = Array.from({ length: 25 }, () => small);
  chunk(uniform, 35).forEach(function (b) {
    assert.ok(b.join(',').length <= 35);
  });

  // Order is preserved across batches.
  const tagged = Array.from({ length: 9 }, (_, i) => '(' + i + ')');
  const flat = [];
  chunk(tagged, 12).forEach(function (b) { b.forEach(function (t) { flat.push(t); }); });
  assert.equal(flat.join(''), tagged.join(''));

  assert.equal(chunk([], 100).length, 0, 'no tuples -> no batches');
});

test('IMP-1: "Backup CSR" is recognized as a queue (abandon stage, entry queue, journey kind)', function () {
  // Backup CSR is a first-class live queue (the DQE pipeline's queue regex
  // is (A_Q_\w+|Backup CSR)). Pre-fix, a call whose only queue leg was
  // Backup CSR was captured as abandon_stage='ivr' with entry_queue=NULL --
  // it fell into the unattributable IVR bucket and disappeared from CSR's
  // per-dept Inbound report/heatmap, permanently (Call_Legs prune ~14d).
  const recs = build([
    leg({ callId: '900001', legId: 1, start: '06/04/2026 09:10:00', stop: '06/04/2026 09:10:15', direction: 'Incoming', caller: '12145551111', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '900001', legId: 2, start: '06/04/2026 09:10:15', stop: '06/04/2026 09:11:45', direction: 'Incoming', caller: '12145551111', callee: '110', calleeName: 'Backup CSR', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  assert.equal(recs.length, 1);
  const r = rec(recs, '900001');
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'queue', 'Backup CSR abandon is a QUEUE abandon, not IVR');
  assert.equal(r.entryQueue, 'Backup CSR');
  assert.equal(r.finalQueue, 'Backup CSR');
  const queueEvents = r.journey.filter(function (ev) { return ev.kind === 'queue'; });
  assert.equal(queueEvents.length, 1, 'the Backup CSR leg renders as a queue journey event');
  assert.equal(queueEvents[0].name, 'Backup CSR');
  // Case-insensitive like the A_Q_ arm; and non-queue names still are not queues.
  assert.equal(h.call('icIsQueueName_', 'BACKUP CSR'), true);
  assert.equal(h.call('icIsQueueName_', 'Backup CSR Team'), false, 'prefix-only lookalikes are NOT queues');
  assert.equal(h.call('icIsQueueName_', 'Jane Backup CSR'), false);
});

// ---- R5: ivr/direct stage split + first_agent capture --------------------------

test('R5: abandoned DIRECT call (rang a person, no queue) -> abandon_stage=direct, firstAgent set', function () {
  // Caller dialed an agent's DID; the ring leg carries the agent's name +
  // a real Departments value (the discriminator -- IVR/menu legs have
  // dept N/A). Pre-fix this landed in the 'ivr' bucket, inflating the
  // Inbound report's "Abandoned in IVR" tile to ~25% of calls.
  const recs = build([
    leg({ callId: '910001', legId: 1, start: '06/04/2026 11:20:00', stop: '06/04/2026 11:20:40', direction: 'Incoming', caller: '12145552222', callee: '352', calleeName: 'Daniel (Dishant) Sahani', dialIn: '19725550123', missed: 'Missed', abandoned: 'Abandoned', dept: 'Customer Success' }),
  ]);
  const r = rec(recs, '910001');
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'direct', 'person-leg abandon is DIRECT, not IVR');
  assert.equal(r.entryQueue, null);
  assert.equal(r.firstAgent, 'Daniel (Dishant) Sahani');
});

test('R5: true IVR abandon stays ivr; firstAgent null when no person leg rang', function () {
  const recs = build([
    leg({ callId: '910002', legId: 1, start: '06/04/2026 05:41:26', stop: '06/04/2026 05:41:43', direction: 'Incoming', caller: '14047773333', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '910002', legId: 2, start: '06/04/2026 05:41:43', stop: '06/04/2026 05:42:27', direction: 'Incoming', caller: '14047773333', callee: '9999', calleeName: 'Normal Call Menu - New', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  const r = rec(recs, '910002');
  assert.equal(r.abandonStage, 'ivr', 'menu legs carry no dept -> still IVR');
  assert.equal(r.firstAgent, null);
});

test('R5: firstAgent = FIRST person leg (queues/menus skipped; phone-shaped callees never stored)', function () {
  const recs = build([
    leg({ callId: '910003', legId: 1, start: '06/04/2026 10:00:00', stop: '06/04/2026 10:00:10', direction: 'Incoming', caller: '12145554444', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '910003', legId: 2, start: '06/04/2026 10:00:10', stop: '06/04/2026 10:00:50', direction: 'Incoming', caller: '12145554444', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820' }),
    leg({ callId: '910003', legId: 3, start: '06/04/2026 10:00:50', stop: '06/04/2026 10:01:10', direction: 'Incoming', caller: '12145554444', callee: '241', calleeName: '+1 (312) 555-0100', dialIn: '19722281820', dept: 'CSR' }),
    leg({ callId: '910003', legId: 4, start: '06/04/2026 10:01:10', connected: '06/04/2026 10:01:10', stop: '06/04/2026 10:05:00', direction: 'Incoming', talk: '0:03:50', caller: '12145554444', callee: '352', calleeName: 'Anna Smith', answered: 'Answered', dialIn: '19722281820', dept: 'CSR' }),
  ]);
  const r = rec(recs, '910003');
  assert.equal(r.firstAgent, 'Anna Smith',
    'IVR (no dept), queue, and phone-shaped legs are all skipped');
});

// FO-1: the first person's RING length -- the direct-line callback figures'
// misdial filter. Start -> stop on an unanswered leg; start -> connected on an
// answered one (CONNECTED is not trusted on an unanswered leg, the outbound
// ring_seconds rule).
test('FO-1: firstRingSec is the first person leg\'s ring: start->stop unanswered, start->connected answered', function () {
  const missed = rec(build([
    leg({ callId: '915001', legId: 1, start: '06/04/2026 10:00:00', stop: '06/04/2026 10:00:10', direction: 'Incoming', caller: '12145550001', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '915001', legId: 2, start: '06/04/2026 10:00:10', connected: '06/04/2026 10:00:10', stop: '06/04/2026 10:00:34', direction: 'Incoming', caller: '12145550001', callee: '352', calleeName: 'Anna Smith', missed: 'Missed', dialIn: '19722281820', dept: 'CSR' }),
  ]), '915001');
  assert.equal(missed.firstAgent, 'Anna Smith');
  assert.equal(missed.firstRingSec, 24, 'the IVR leg is not the ring; a CONNECTED stamp on an unanswered leg is ignored');
  const quick = rec(build([
    leg({ callId: '915002', legId: 1, start: '06/04/2026 10:00:00', stop: '06/04/2026 10:00:03', direction: 'Incoming', caller: '12145550002', callee: '352', calleeName: 'Anna Smith', missed: 'Missed', abandoned: 'Abandoned', dialIn: '19725550123', dept: 'CSR' }),
  ]), '915002');
  assert.equal(quick.firstRingSec, 3, 'a caller who hangs up after 3 s');
  const answered = rec(build([
    leg({ callId: '915003', legId: 1, start: '06/04/2026 10:01:10', connected: '06/04/2026 10:01:16', stop: '06/04/2026 10:05:00', direction: 'Incoming', talk: '0:03:44', caller: '12145550003', callee: '352', calleeName: 'Anna Smith', answered: 'Answered', dialIn: '19722281820', dept: 'CSR' }),
  ]), '915003');
  assert.equal(answered.firstRingSec, 6, 'answered: start to connect, never the talk time');
  const ivr = rec(build([
    leg({ callId: '915004', legId: 1, start: '06/04/2026 05:41:26', stop: '06/04/2026 05:41:43', direction: 'Incoming', caller: '14047770004', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
  ]), '915004');
  assert.equal(ivr.firstRingSec, null, 'no person rang: no ring length');
  const bad = h.call('icFirstRingSec_', ['915005', 1, 'not a date', '', '06/04/2026 10:00:00']);
  assert.equal(bad, null, 'an unparseable start is unknown, never 0');
});

// S2C-1 (broad-scan 2026-09-23): on an answered queue call the agent's own
// OUTGOING talk leg carries the CALLER's CNAM in CALLEE_NAME (callee = the
// external number) plus the agent's Departments value, so first_agent stored a
// customer's raw name -- while the journey masks the same leg to initials.
test('S2C-1: firstAgent skips a leg whose CALLEE is an external number (never a customer CNAM)', function () {
  const recs = build([
    leg({ callId: '910004', legId: 1, start: '06/04/2026 10:00:00', stop: '06/04/2026 10:00:30', direction: 'Incoming', caller: '12145556666', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820' }),
    leg({ callId: '910004', legId: 2, start: '06/04/2026 10:00:30', connected: '06/04/2026 10:00:30', stop: '06/04/2026 10:04:00', direction: 'Outgoing', talk: '0:03:30', caller: '352', callee: '12145556666', calleeName: 'JOHN SMITH', answered: 'Answered', dialIn: '19722281820', dept: 'CSR' }),
  ]);
  const r = rec(recs, '910004');
  assert.notEqual(r.firstAgent, 'JOHN SMITH', 'a caller\'s CNAM must never be stored as first_agent');
  assert.equal(r.firstAgent, null);
  const jNames = r.journey.map(function (ev) { return ev.name; });
  assert.ok(jNames.indexOf('JOHN SMITH') === -1, 'the journey still masks the same leg');
});

// ---- Internal-transfer path enrichment (journey-only, unique-match-only) ------
// An agent answers an inbound call and transfers the caller to a queue; the
// caller abandons in that queue. The transfer-abandon is a SEPARATE
// internal-only leg group the record builder drops, so the caller's captured
// inbound journey used to just end at the transfer. The enrichment cross-refs
// the abandon to the answering agent's concurrent inbound call and, ONLY on a
// unique match, appends one synthetic transfer-abandon event to that journey.
// Metric fields (disposition/counts/queues) are NEVER touched.

// A captured inbound answered by ext 215 (RAYMOND MATHEWS), 10:00:05 -> 10:05:00.
function capturedInboundAnsweredBy215(callId) {
  return [
    leg({ callId: callId, legId: 1, start: '06/04/2026 09:59:50', stop: '06/04/2026 10:00:05', direction: 'Incoming', caller: '12145559999', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820' }),
    leg({ callId: callId, legId: 2, start: '06/04/2026 10:00:05', connected: '06/04/2026 10:00:05', stop: '06/04/2026 10:05:00', direction: 'Incoming', talk: '0:04:55', caller: '12145559999', callee: '215', calleeName: 'Raymond (Ray) Mathews', answered: 'Answered', dialIn: '19722281820', dept: 'CSR' }),
  ];
}
// The internal-only transfer group: ext 215 transfers to A_Q_Spanish @ 10:03:00,
// caller abandons after a 40s wait. No Incoming leg -> not its own record.
function transferAbandonBy215(callId, startTime) {
  return leg({ callId: callId, legId: 1, start: startTime, stop: '06/04/2026 10:03:40', direction: 'Internal', talk: '0:00:00', callTime: '0:00:40', caller: '215', callee: '260', calleeName: 'A_Q_Spanish', abandoned: 'Abandoned', missed: 'Missed' });
}

test('transfer-path: unique concurrent inbound -> synthetic abandon appended to that journey', function () {
  const recs = build(capturedInboundAnsweredBy215('820001').concat([
    transferAbandonBy215('820900', '06/04/2026 10:03:00'),
  ]));
  // Round-17: the internal group is ALSO written as its own record (it is the
  // receiving dept's abandon, and their Missed report's path button keys on
  // it). The caller's enrichment below is unchanged.
  assert.equal(recs.length, 2);
  const r = rec(recs, '820001');
  assert.ok(r, 'the captured inbound record exists');
  // Metric fields are untouched -- the caller was still ANSWERED; queues from
  // the call's OWN legs only.
  assert.equal(r.disposition, 'answered');
  assert.equal(r.entryQueue, 'A_Q_CSR');
  assert.equal(r.finalQueue, 'A_Q_CSR');
  assert.equal(r.numQueues, 1);
  assert.equal(r.numTransfers, 0);
  // The journey gains ONE synthetic transfer-abandon event at the end.
  assert.equal(r.journey.length, 3);
  const t = r.journey[r.journey.length - 1];
  assert.equal(t.kind, 'queue');
  assert.equal(t.name, 'A_Q_Spanish');
  assert.equal(t.abandoned, true);
  assert.equal(t.transfer, true, 'flagged as a cross-referenced enrichment');
  assert.equal(t.t, '10:03:00');
  assert.equal(t.secs, 40);
});

test('transfer-path (Round-17): the matched internal group is written, linked, and origin-prefixed', function () {
  const recs = build(capturedInboundAnsweredBy215('820001').concat([
    transferAbandonBy215('820900', '06/04/2026 10:03:00'),
  ]));
  const ir = rec(recs, '820900');
  assert.ok(ir, 'the receiving dept needs a record to hang its "path" drill on');
  assert.equal(ir.isInternal, true, 'journey-only: every metric query excludes is_internal');
  assert.equal(ir.relatedCallId, '820001', 'links back to the caller\'s call');
  // Its OWN metric fields describe the internal leg, untouched by the prefix.
  assert.equal(ir.entryQueue, 'A_Q_Spanish');
  assert.equal(ir.disposition, 'abandoned');

  // The journey reads as ONE story: origin queue -> answering agent -> the
  // abandon in the receiving queue.
  const kinds = ir.journey.map(function (e) { return e.kind + ':' + e.name; });
  assert.deepEqual(JSON.parse(JSON.stringify(kinds)),
    ['queue:A_Q_CSR', 'answer:Raymond (Ray) Mathews', 'queue:A_Q_Spanish']);
  // The two reconstructed events are flagged as cross-referenced, the call's
  // own leg is not -- provenance stays legible.
  assert.equal(ir.journey[0].origin, true);
  assert.equal(ir.journey[0].transfer, true);
  assert.equal(ir.journey[1].origin, true);
  assert.equal(ir.journey[1].talk, 295, 'the agent\'s real talk seconds (10:00:05 -> 10:05:00)');
  assert.ok(!ir.journey[2].origin, 'the abandon is this call\'s own leg, not reconstructed');
  assert.equal(ir.journey[2].abandoned, true);
});

test('transfer-path (Round-17): an AMBIGUOUS group is still written, but WITHOUT a fabricated origin', function () {
  const recs = build(
    capturedInboundAnsweredBy215('820010').concat(
    capturedInboundAnsweredBy215('820011')).concat([
      transferAbandonBy215('820910', '06/04/2026 10:03:00'),
  ]));
  const ir = rec(recs, '820910');
  assert.ok(ir, 'still captured -- the receiving dept sees the abandon either way');
  // Unset is written as SQL NULL (icSqlStr_ treats null/undefined alike).
  assert.ok(ir.relatedCallId == null, 'never guesses which of two concurrent calls owns it');
  assert.deepEqual(JSON.parse(JSON.stringify(ir.journey.map(function (e) { return e.name; }))),
    ['A_Q_Spanish'], 'no origin hop invented when the match is not unique');
});

test('transfer-path: AMBIGUOUS (agent on two concurrent inbound calls) -> no enrichment', function () {
  const recs = build(
    capturedInboundAnsweredBy215('820002').concat(
    capturedInboundAnsweredBy215('820003')).concat([
      transferAbandonBy215('820901', '06/04/2026 10:03:00'),
  ]));
  // Both captured calls stay 2-event journeys; neither gets the abandon.
  assert.equal(rec(recs, '820002').journey.length, 2);
  assert.equal(rec(recs, '820003').journey.length, 2);
  assert.ok(recs.every(r => r.journey.every(e => !e.transfer)),
    'never guesses which of two concurrent calls owns the transfer');
});

test('transfer-path: no concurrent inbound for the ext -> left as-is (no path reconstructed)', function () {
  const recs = build(capturedInboundAnsweredBy215('820004').concat([
    // ext 999 transfers/abandons, but no captured inbound was answered by 999.
    leg({ callId: '820902', legId: 1, start: '06/04/2026 10:03:00', stop: '06/04/2026 10:03:30', direction: 'Internal', caller: '999', callee: '260', calleeName: 'A_Q_Spanish', abandoned: 'Abandoned', missed: 'Missed' }),
  ]));
  const r = rec(recs, '820004');
  assert.equal(r.journey.length, 2, 'unchanged');
  assert.ok(r.journey.every(e => !e.transfer));
});

test('transfer-path: abandon OUTSIDE the +/-5s window is not attached (no window widening)', function () {
  const recs = build(capturedInboundAnsweredBy215('820005').concat([
    // Abandon at 10:05:10 -- 10s past the answered leg stop (10:05:00) -> miss.
    transferAbandonBy215('820903', '06/04/2026 10:05:10'),
  ]));
  const r = rec(recs, '820005');
  assert.equal(r.journey.length, 2, 'temporal near-miss stays unresolved');
});

// ---- L2: authoritative per-date replace (writeInboundCallsToNeon opts) --------
// A fake JDBC conn records every executed statement so we can assert the
// authoritative write DELETEs the payload's dates (same txn, before the upsert)
// and a plain write does not. Stubs getReachableNeonConn_ (neonWrite.js, not
// loaded); no HMAC_SECRET so the caller_hash path stays off (cdrHashPhone_ is
// never reached).
function fakeInboundConn(cap) {
  cap.executed = []; cap.commits = 0; cap.rollbacks = 0;
  function stmt() { return { execute: function (sql) { cap.executed.push(sql); return true; }, close: function () {} }; }
  return {
    setAutoCommit: function () {},
    createStatement: stmt,
    commit: function () { cap.commits++; },
    rollback: function () { cap.rollbacks++; },
    close: function () {},
  };
}
const L2_ROWS = [
  leg({ callId: '668970', legId: 1, start: '06/04/2026 10:36:07', stop: '06/04/2026 10:36:25', direction: 'Incoming', caller: '12159998888', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
  leg({ callId: '668970', legId: 3, start: '06/04/2026 10:37:06', stop: '06/04/2026 10:38:24', direction: 'Incoming', caller: '12159998888', callee: '108', calleeName: 'A_Q_Intake', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
];

test('L2: authoritative write DELETEs the payload dates before the upsert (same txn)', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  h.call('writeInboundCallsToNeon', L2_ROWS, { authoritative: true });
  const dels = cap.executed.filter(s => /DELETE FROM inbound_calls/.test(s));
  assert.equal(dels.length, 1, 'exactly one DELETE fired');
  assert.match(dels[0], /call_date IN \('2026-06-04'::date\)/, 'DELETE scoped to the payload date');
  const delIdx = cap.executed.findIndex(s => /DELETE FROM inbound_calls/.test(s));
  const insIdx = cap.executed.findIndex(s => /INSERT INTO inbound_calls/.test(s));
  assert.ok(delIdx >= 0 && insIdx > delIdx, 'DELETE precedes the INSERT');
  assert.equal(cap.commits, 1, 'one commit (delete + insert are atomic)');
});

test('PC-10: a write with NO HMAC_SECRET is logged and reported as hashless (it used to leave no trace)', function () {
  const cap = {};
  const logs = [];
  const prevLogger = h.ctx.Logger;
  h.ctx.Logger = { log: function () { logs.push(Array.prototype.join.call(arguments, ' ')); } };
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  try {
    const res = h.call('writeInboundCallsToNeon', L2_ROWS);
    assert.equal(res.hashless, true, 'the :Inbound Pipeline Health row keys on this');
    assert.ok(logs.some(function (l) { return /HMAC_SECRET not set/.test(l); }), logs.join('|'));
  } finally { h.ctx.Logger = prevLogger; }
});

test('L2: non-authoritative write is upsert-only (no DELETE)', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  h.call('writeInboundCallsToNeon', L2_ROWS);   // no opts -> upsert-only
  assert.equal(cap.executed.filter(s => /DELETE FROM inbound_calls/.test(s)).length, 0,
    'a partial-set caller (no authoritative) never deletes');
  assert.ok(cap.executed.some(s => /INSERT INTO inbound_calls/.test(s)), 'still upserts');
});

// ---- P-1: expectedDateIso pins the authoritative replace to the import's date.
// A stray carry-over leg from the previous day (the F2 scenario) used to put
// D-1 into the payload's date set -- the authoritative DELETE then wiped ALL
// of D-1's inbound_calls rows (no sheet primary -> permanent loss) and
// replaced them with the lone stray fragment.
const P1_STRAY_ROWS = L2_ROWS.concat([
  leg({ callId: '555001', legId: 1, start: '06/03/2026 14:00:00', stop: '06/03/2026 14:01:00', direction: 'Incoming', caller: '12155550000', callee: '108', calleeName: 'A_Q_Intake', dialIn: '19722281820' }),
]);

test('P-1: stray-dated records are dropped and the DELETE never touches their date', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  h.call('writeInboundCallsToNeon', P1_STRAY_ROWS,
    { authoritative: true, expectedDateIso: '2026-06-04' });
  const dels = cap.executed.filter(s => /DELETE FROM inbound_calls/.test(s));
  assert.equal(dels.length, 1, 'exactly one DELETE fired');
  assert.match(dels[0], /call_date IN \('2026-06-04'::date\)/, 'DELETE scoped to the expected date');
  assert.ok(!dels[0].includes('2026-06-03'), 'the stray D-1 date is NOT deleted');
  const ins = cap.executed.filter(s => /INSERT INTO inbound_calls/.test(s)).join('\n');
  assert.ok(!ins.includes('2026-06-03'), 'the stray fragment is not written either');
});

test('P-1: without expectedDateIso the old trust-the-payload behavior is unchanged', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  h.call('writeInboundCallsToNeon', P1_STRAY_ROWS, { authoritative: true });
  const dels = cap.executed.filter(s => /DELETE FROM inbound_calls/.test(s));
  assert.equal(dels.length, 1);
  assert.ok(dels[0].includes('2026-06-04') && dels[0].includes('2026-06-03'),
    'both payload dates deleted when no expected date is pinned (legacy contract)');
});

// ---- R8-N: capture-time queue-name normalization (raw -> QCD-canonical) -----
// Seeded from Dept Config's "Inbound queue aliases" `raw=canonical` pairs
// (cross-project best-effort read, the INV-46 soft-coupling pattern).

const DC_HEADERS_N = ['Department', 'QCD Queues', 'Overview Parent', 'Team Avg Excludes',
  'Queue Ext Overrides', 'Active', 'Updated By', 'Updated At', 'Notes', 'Inbound Queue Aliases'];
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

function installDeptConfigN(aliasCell, active) {
  h.ctx.getTargetSsId_ = function () { return 'fake'; };   // STH-1: the fake workbook's own id
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Dept Config': [DC_HEADERS_N,
      ['CSR', 'A_Q_CustomerSuccess', '', '', '', active === false ? 'FALSE' : 'TRUE',
       'admin@x.com', '', '', aliasCell]],
  } });
}

test('R8-N: icQueueCanonicalMap_ parses raw=canonical pairs; plain aliases and inactive rows do not map', function () {
  installDeptConfigN('A_Q_CSR=A_Q_CustomerSuccess, Backup CSR');
  h.call('icResetConfigMemos_');   // F1: one reset covers every Dept-Config memo
  const map = h.call('icQueueCanonicalMap_');
  assert.equal(map['a_q_csr'], 'A_Q_CustomerSuccess', 'pair maps (case-insensitive key)');
  assert.equal(map['backup csr'], undefined, 'plain alias stays attribution-only');
  installDeptConfigN('A_Q_CSR=A_Q_CustomerSuccess', /*active=*/false);
  h.call('icResetConfigMemos_');   // F1: one reset covers every Dept-Config memo
  assert.deepEqual(Object.keys(h.call('icQueueCanonicalMap_')), [], 'inactive row ignored');
  delete h.ctx.getTargetSsId_;
});

test('R8-N: entry/final_queue are translated at capture; the journey keeps the RAW name', function () {
  installDeptConfigN('A_Q_Intake=A_Q_IntakeCanon');
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  h.call('writeInboundCallsToNeon', L2_ROWS);
  const ins = cap.executed.filter(s => /INSERT INTO inbound_calls/.test(s))[0];
  assert.ok(ins, 'insert fired');
  assert.match(ins, /'A_Q_IntakeCanon'/, 'entry_queue translated to the canonical name');
  assert.match(ins, /A_Q_Intake(?!Canon)/, 'journey JSON keeps the raw phone-system name');
  delete h.ctx.getTargetSsId_;
});

test('R8-N: no Dept Config reachable -> capture stays raw (best-effort no-op)', function () {
  delete h.ctx.getTargetSsId_;   // loader can't resolve the target ss
  h.state.spreadsheet = null;
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  h.call('writeInboundCallsToNeon', L2_ROWS);
  const ins = cap.executed.filter(s => /INSERT INTO inbound_calls/.test(s))[0];
  assert.match(ins, /'A_Q_Intake'/, 'raw name preserved when no map is available');
});

// ---- F1: queue-name recognition is fed by Dept Config, not just the regex ----
// The hardcoded /^A_Q_/ + 'Backup CSR' patterns already cost one silent,
// permanent mis-capture (IMP-1). A queue named outside them used to yield
// entry_queue=NULL -> attributable to NO dept -> invisible in every dept's
// Inbound report AND in the two diagnostics that scan entry_queue.

test('F1b: BRAND-PREFIXED queues are recognized without any config (UDC_/UUC_A_Q_*)', function () {
  h.call('icResetConfigMemos_');   // prove it needs no Dept Config at all
  // Both are first-class queues per the DQE pipeline's DQE_EXCLUDED_AGENTS;
  // the old `^A_Q_` anchor made them invisible to the inbound capture
  // (UDC_A_Q_Main measured at 38 abandoned calls in one ~8-week window).
  assert.equal(h.call('icIsQueueName_', 'UDC_A_Q_Main'), true);
  assert.equal(h.call('icIsQueueName_', 'UUC_A_Q_Main'), true);
  assert.equal(h.call('icIsQueueName_', 'udc_a_q_main'), true, 'case-insensitive');
  assert.equal(h.call('icIsQueueName_', 'A_Q_CustomerSuccess'), true, 'unprefixed still matches');
  // The 'Backup CSR' arm must stay EXACT -- widening it the way the DQE
  // pipeline's boundary pattern does would make a person a queue (IMP-1 pins).
  assert.equal(h.call('icIsQueueName_', 'Jane Backup CSR'), false);
  assert.equal(h.call('icIsQueueName_', 'Backup CSR Team'), false);
  // A brand IVR node is NOT a queue -- it carries no A_Q_ token.
  assert.equal(h.call('icIsQueueName_', 'Universal Dialysis Center'), false);
  assert.equal(h.call('icIsQueueName_', 'PAP Advt'), false);
});

test('F1b: a UDC-prefixed queue abandon is a QUEUE abandon with entry_queue set', function () {
  h.call('icResetConfigMemos_');
  const recs = build([
    leg({ callId: '990100', legId: 1, start: '07/23/2026 10:00:00', stop: '07/23/2026 10:00:12',
          direction: 'Incoming', caller: '12145551111', callee: '999',
          calleeName: 'Universal Dialysis Center', dialIn: '18668646332' }),
    leg({ callId: '990100', legId: 2, start: '07/23/2026 10:00:12', stop: '07/23/2026 10:02:40',
          direction: 'Incoming', caller: '12145551111', callee: '150',
          calleeName: 'UDC_A_Q_Main', dialIn: '18668646332',
          missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  const r = rec(recs, '990100');
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'queue', 'was mis-filed as ivr before F1b');
  assert.equal(r.entryQueue, 'UDC_A_Q_Main', 'attributable now (was NULL)');
  assert.equal(r.numQueues, 1);
});

test('F1: a Dept-Config queue name outside the A_Q_/Backup-CSR patterns is recognized', function () {
  h.call('icResetConfigMemos_');
  assert.equal(h.call('icIsQueueName_', 'Sales Overflow'), false,
    'not a queue while no config is loaded (pre-F1 behavior)');

  installDeptConfigN('Sales Overflow');          // a RAW inbound alias
  h.call('icResetConfigMemos_');
  h.call('icLoadConfiguredQueueNames_');
  assert.equal(h.call('icIsQueueName_', 'Sales Overflow'), true, 'alias-listed name is a queue');
  assert.equal(h.call('icIsQueueName_', 'sales overflow'), true, 'match is case-insensitive');
  assert.equal(h.call('icIsQueueName_', 'A_Q_CustomerSuccess'), true,
    'the QCD Queues column feeds recognition too');
  assert.equal(h.call('icIsQueueName_', 'Sales'), false, 'unrelated names are still not queues');
  assert.equal(h.call('icIsQueueName_', 'A_Q_Anything'), true, 'the regex arm still stands alone');
  delete h.ctx.getTargetSsId_;
  h.call('icResetConfigMemos_');
});

test('F1: the raw side of a raw=canonical pair is recognized; digit-only tokens are not', function () {
  installDeptConfigN('A_Q_CSR=A_Q_CustomerSuccess, 138');
  h.call('icResetConfigMemos_');
  h.call('icLoadConfiguredQueueNames_');
  assert.equal(h.call('icIsQueueName_', 'A_Q_CSR'), true);
  assert.equal(h.call('icIsQueueName_', '138'), false,
    'a digit token is an extension, never a queue name');
  delete h.ctx.getTargetSsId_;
  h.call('icResetConfigMemos_');
});

test('F1: an inactive Dept Config row contributes no queue names', function () {
  installDeptConfigN('Sales Overflow', /*active=*/false);
  h.call('icResetConfigMemos_');
  h.call('icLoadConfiguredQueueNames_');
  assert.equal(h.call('icIsQueueName_', 'Sales Overflow'), false);
  delete h.ctx.getTargetSsId_;
  h.call('icResetConfigMemos_');
});

// ---- F2: the zero-record authoritative cleanup ------------------------------
// inbound_calls has no sheet primary, so a date whose legitimate record count
// is zero could never shed phantom rows from an earlier import: the writer
// returned before the authoritative DELETE. Gated on a NON-EMPTY source, since
// an unreadable grid is the one case where deleting would destroy good data.

// Internal-only legs (no Incoming leg): real source rows that yield no
// INBOUND call record -- the shape of a date whose legitimate count is zero.
const F2_INTERNAL_ONLY = [
  leg({ callId: '5001', legId: 1, start: '07/20/2026 09:00:00', stop: '07/20/2026 09:00:30',
        direction: 'Outgoing', caller: '101', callerName: 'Jane Agent',
        callee: '102', calleeName: 'Bob Agent', talk: '0:00:25', answered: 'Answered', dept: 'CSR' }),
];

test('F2: authoritative + source rows + zero records -> DELETEs the expected date', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  const res = h.call('writeInboundCallsToNeon', F2_INTERNAL_ONLY,
    { authoritative: true, expectedDateIso: '2026-07-20' });
  const del = (cap.executed || []).filter(s => /DELETE FROM inbound_calls/.test(s));
  assert.equal(del.length, 1, 'the stale date was deleted');
  assert.match(del[0], /call_date = '2026-07-20'::date/, 'scoped to the EXPECTED date only');
  assert.equal(res.inserted, 0);
  assert.ok(!(cap.executed || []).some(s => /INSERT INTO inbound_calls/.test(s)),
    'nothing inserted');
});

test('F2: an EMPTY source never deletes (an unreadable grid must not destroy data)', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  const res = h.call('writeInboundCallsToNeon', [],
    { authoritative: true, expectedDateIso: '2026-07-20' });
  // Field-wise, not deepEqual: the object crosses the vm realm boundary, so it
  // is never reference-equal to a host-realm literal under assert/strict.
  assert.equal(res.inserted, 0);
  assert.equal(res.skipped, 0);
  assert.equal(res.cleared, undefined, 'no cleanup was attempted');
  assert.equal((cap.executed || []).length, 0, 'no statement ran at all');
});

test('F2: NON-authoritative zero-record runs never delete', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  h.call('writeInboundCallsToNeon', F2_INTERNAL_ONLY, { expectedDateIso: '2026-07-20' });
  assert.ok(!(cap.executed || []).some(s => /DELETE FROM inbound_calls/.test(s)));
});

test('F2: zero records + Neon unreachable -> flagged unreachable so the date is retried', function () {
  h.ctx.getReachableNeonConn_ = function () { return null; };
  const res = h.call('writeInboundCallsToNeon', F2_INTERNAL_ONLY,
    { authoritative: true, expectedDateIso: '2026-07-20' });
  assert.equal(res.unreachable, true,
    'the deferred mirror must keep the date queued rather than mark it done');
});

test('C-1: an ALL-STRAY yield refuses the zero-record cleanup (wrong-day grid must not delete)', function () {
  // Source grid holds ONLY records dated outside the expected date -- the
  // signature of a mislabeled/wrong-day Call_Legs grid, not a zero-call day.
  // The old gate ("source non-empty") deleted the expected date's rows here;
  // with no sheet primary that loss is permanent past the retention window.
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  const strayOnly = [
    leg({ callId: '555001', legId: 1, start: '06/03/2026 14:00:00', stop: '06/03/2026 14:01:00',
          direction: 'Incoming', caller: '12155550000', callee: '108',
          calleeName: 'A_Q_Intake', dialIn: '19722281820' }),
  ];
  const res = h.call('writeInboundCallsToNeon', strayOnly,
    { authoritative: true, expectedDateIso: '2026-06-04' });
  assert.equal(res.allStray, true, 'refusal is reported to the caller');
  assert.equal(res.strayCount, 1);
  assert.equal(res.cleared, undefined, 'no cleanup happened');
  assert.equal((cap.executed || []).length, 0,
    'no statement ran -- the expected date\'s rows are untouched');
});

test('C-6: an ALL-UNPARSED yield refuses the zero-record cleanup (format drift must not delete)', function () {
  // Every record the grid yields has an unparseable first-leg timestamp, so
  // callDate is null on all of them -- the timestamp-format-drift signature.
  // Without the C-6 arm these pass the stray gate (they are not stray-DATED,
  // they are date-LESS) and the delete-only pass would wipe the expected date
  // while the capture is blind.
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeInboundConn(cap); };
  const unparsedOnly = [
    leg({ callId: '555002', legId: 1, start: '2026-06-04T14:00:00Z', stop: '2026-06-04T14:01:00Z',
          direction: 'Incoming', caller: '12155550000', callee: '108',
          calleeName: 'A_Q_Intake', dialIn: '19722281820' }),
  ];
  const res = h.call('writeInboundCallsToNeon', unparsedOnly,
    { authoritative: true, expectedDateIso: '2026-06-04' });
  assert.equal(res.allUnparsed, true, 'refusal is reported to the caller');
  assert.equal(res.unparsedDropped, 1);
  assert.equal(res.cleared, undefined, 'no cleanup happened');
  assert.equal((cap.executed || []).length, 0,
    'no statement ran -- the expected date\'s rows are untouched');
});

// ---- Round-16: internal-origin queue calls (journey-only capture) -----------
// An employee dials another dept's queue internally (every leg
// Direction=Internal) and the call is abandoned. Previously dropped entirely,
// so the Missed report's "path" drill answered "not in the inbound-call
// records". Now captured as a FLAGGED record (isInternal) that every metric
// query excludes -- fixture modeled on the 2026-08-04 production sample
// (ext 270 -> A_Q_Eligibility_MM&R, ring cycling through three agents).

test('internal-origin queue call: captured as an isInternal record with the full journey', function () {
  const recs = build([
    leg({ callId: '1783982365872', legId: 1, start: '08/04/2026 14:20:15', connected: '08/04/2026 14:20:16', stop: '08/04/2026 14:21:59', direction: 'Internal', callTime: '0:01:43', caller: '270', callerName: 'Sonia Santos', callee: '383', calleeName: 'A_Q_Eligibility_MM&R', missed: 'Missed', abandoned: 'Abandoned', dept: 'Patient Intake - Supplies' }),
    leg({ callId: '1783982365878', legId: 1, parent: '1783982365872', start: '08/04/2026 14:20:16', stop: '08/04/2026 14:20:26', direction: 'Internal', callTime: '0:00:10', caller: 'CallQueue (383)', callee: '283', calleeName: 'Felisha Casey', missed: 'Missed', dept: 'Patient Intake - Mobility/DME' }),
    leg({ callId: '1783982365947', legId: 1, parent: '1783982365872', start: '08/04/2026 14:20:36', stop: '08/04/2026 14:20:46', direction: 'Internal', callTime: '0:00:10', caller: '383', callee: '236', calleeName: 'Amber (Aayushi) Panchal', missed: 'Missed', dept: 'Eligibility Verification' }),
  ]);
  assert.equal(recs.length, 1, 'the internal queue call is captured');
  const r = rec(recs, '1783982365872');
  assert.equal(r.isInternal, true);
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.abandonStage, 'queue');
  assert.equal(r.entryQueue, 'A_Q_Eligibility_MM&R');
  assert.equal(r.callDate, '2026-08-04');
  assert.equal(r.callStart, '14:20:15');
  assert.equal(r.callerNumber, null, 'no external caller -- writes a NULL caller_hash');
  assert.ok(r.waitSeconds >= 100 && r.waitSeconds <= 110, 'wait = origin start -> abandon stop (~104s)');
  // Journey: the queue leg + both agent rings survive for the path drill.
  const names = r.journey.map(function (ev) { return ev.name; });
  assert.ok(names.indexOf('A_Q_Eligibility_MM&R') !== -1, 'queue event present');
  assert.ok(names.indexOf('Felisha Casey') !== -1 && names.indexOf('Amber (Aayushi) Panchal') !== -1,
    'agent ring events present');
});

test('internal agent-to-agent call (no queue leg) stays uncaptured', function () {
  const recs = build([
    leg({ callId: '990001', legId: 1, start: '08/04/2026 15:00:00', connected: '08/04/2026 15:00:02', stop: '08/04/2026 15:01:00', direction: 'Internal', talk: '0:00:58', caller: '270', callee: '283', calleeName: 'Felisha Casey', answered: 'Answered', dept: 'CSR' }),
  ]);
  assert.equal(recs.length, 0, 'no queue leg -> not captured');
});

test('external inbound records stay isInternal=false (metric queries key on the flag)', function () {
  const recs = build(capturedInboundAnsweredBy215('830001'));
  assert.equal(rec(recs, '830001').isInternal, false);
});

// ---- Round-16b: internal record links its originating inbound call ----------
// The owner's "nested timeframe" heuristic: an internal queue call placed
// WHILE the originating employee was answering a captured inbound call
// (customer parked on hold) carries relatedCallId -> that call, so the path
// drill can present the full story. Unique-match-only, the R11-N discipline.

test('internal call nested in the originator’s answered inbound: relatedCallId links it (unique match)', function () {
  const recs = build(capturedInboundAnsweredBy215('840001').concat([
    // ext 215 dials A_Q_Spanish at 10:02, rings out MISSED (not abandoned --
    // an abandoned unique match becomes R11-N enrichment instead).
    leg({ callId: '840900', legId: 1, start: '06/04/2026 10:02:00', stop: '06/04/2026 10:02:30', direction: 'Internal', callTime: '0:00:30', caller: '215', callee: '260', calleeName: 'A_Q_Spanish', missed: 'Missed' }),
  ]));
  assert.equal(recs.length, 2, 'captured inbound + the standalone internal record');
  const ir = rec(recs, '840900');
  assert.equal(ir.isInternal, true);
  assert.equal(ir.relatedCallId, '840001', 'linked to the call the employee was on');
  assert.equal(rec(recs, '840001').relatedCallId, undefined, 'external record carries no link');
});

test('ambiguous nesting (two concurrent calls) or no concurrent call: no link', function () {
  // Two captured inbounds answered by 215 over the same window -> ambiguous.
  const recs = build(capturedInboundAnsweredBy215('850001')
    .concat(capturedInboundAnsweredBy215('850002'))
    .concat([
      leg({ callId: '850900', legId: 1, start: '06/04/2026 10:02:00', stop: '06/04/2026 10:02:30', direction: 'Internal', callTime: '0:00:30', caller: '215', callee: '260', calleeName: 'A_Q_Spanish', missed: 'Missed' }),
    ]));
  assert.equal(rec(recs, '850900').relatedCallId, undefined, 'ambiguous -> never guesses');
});

// ── Round-17b: WHO placed an internal-origin call ───────────────────────────
// `firstAgent` derives from the CALLEE name across the group's legs, and an
// internal-origin group's only callee IS the queue (which icIsQueueName_
// skips), so these records carried no indication of who placed the call --
// the receiving dept's path drill read "an internal call abandoned in your
// queue" with nothing actionable. The originator lives in the CALLER columns.
// Fixture mirrors the owner's real 2026-08-21 legs (Field Ops rep on an
// OUTBOUND patient call dials A_Q_Spanish for translation; nobody answers).

test('internal-origin: captures the originating agent + raw org label from the caller side', function () {
  const recs = build([
    leg({ callId: '830001', legId: 1, start: '08/21/2026 07:14:57',
          connected: '08/21/2026 07:14:57', stop: '08/21/2026 07:20:07',
          direction: 'Internal', callTime: '0:05:09',
          caller: '279', callerName: 'Marie (Muskaan) Jindal',
          callee: '138', calleeName: 'A_Q_Spanish',
          missed: 'Missed', abandoned: 'Abandoned',
          dept: 'Field Operations (Market Activity)' }),
  ]);
  const r = rec(recs, '830001');
  assert.ok(r, 'the internal-origin abandon is captured (the receiving queue drills it)');
  assert.equal(r.isInternal, true);
  assert.equal(r.originAgent, 'Marie (Muskaan) Jindal');
  assert.equal(r.originDept, 'Field Operations (Market Activity)');
  // firstAgent stays null -- the only callee is the queue. That is exactly the
  // hole originAgent fills; it must not be papered over by reusing firstAgent.
  assert.equal(r.firstAgent, null);
  // Metric fields untouched by the addition.
  assert.equal(r.disposition, 'abandoned');
  assert.equal(r.entryQueue, 'A_Q_Spanish');
});

test('internal-origin: a phone-shaped or queue caller name is never stored as the originator', function () {
  const phoneNamed = build([
    leg({ callId: '830002', legId: 1, start: '08/21/2026 08:00:00', stop: '08/21/2026 08:02:00',
          direction: 'Internal', callTime: '0:02:00',
          caller: '12145559999', callerName: '+1 214 555 9999',
          callee: '138', calleeName: 'A_Q_Spanish',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'CSR' }),
  ]);
  assert.equal(rec(phoneNamed, '830002').originAgent, null,
    'a raw number must never land in origin_agent (the firstAgent PHI guard)');

  const queueNamed = build([
    leg({ callId: '830003', legId: 1, start: '08/21/2026 08:10:00', stop: '08/21/2026 08:12:00',
          direction: 'Internal', callTime: '0:02:00',
          caller: '144', callerName: 'A_Q_FieldOps',
          callee: '138', calleeName: 'A_Q_Spanish',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'CSR' }),
  ]);
  assert.equal(rec(queueNamed, '830003').originAgent, null, 'a queue is not an originator');
  // A blank/N-A org label yields null rather than the literal string.
  const noDept = build([
    leg({ callId: '830004', legId: 1, start: '08/21/2026 08:20:00', stop: '08/21/2026 08:22:00',
          direction: 'Internal', callTime: '0:02:00',
          caller: '279', callerName: 'Marie (Muskaan) Jindal',
          callee: '138', calleeName: 'A_Q_Spanish',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'N/A' }),
  ]);
  assert.equal(rec(noDept, '830004').originDept, null);
  assert.equal(rec(noDept, '830004').originAgent, 'Marie (Muskaan) Jindal');
});

test('PC-7: an EXTERNAL caller\'s CNAM is never stored as the originator, whatever its shape', function () {
  // The phone-shaped test above passes because the NAME looks like a number.
  // A real CNAM does not: an outbound call whose customer was transferred into
  // a queue has no Incoming leg (captured internal-origin), and its queue leg
  // can carry the customer as CALLER -- pre-PC-7 "SMITH JOHN" landed in
  // origin_agent, shown to the receiving dept's managers as the requester.
  const recs = build([
    leg({ callId: '830020', legId: 1, start: '08/21/2026 08:30:00', stop: '08/21/2026 08:32:00',
          direction: 'Internal', callTime: '0:02:00',
          caller: '12145559999', callerName: 'SMITH JOHN',
          callee: '138', calleeName: 'A_Q_Spanish',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'CSR' }),
  ]);
  assert.equal(rec(recs, '830020').originAgent, null);
});

test('externally-originated calls carry NO originator (the field is internal-only)', function () {
  const recs = build([
    leg({ callId: '830010', legId: 1, start: '08/21/2026 09:00:00', stop: '08/21/2026 09:00:20',
          direction: 'Incoming', caller: '12145550000', callerName: 'WIRELESS CALLER',
          callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820',
          missed: 'Missed', abandoned: 'Abandoned' }),
  ]);
  const r = rec(recs, '830010');
  assert.ok(!r.isInternal, 'an externally-originated call is never flagged internal');
  assert.equal(r.originAgent, null, 'nothing changes for the externally-originated population');
  assert.equal(r.originDept, null);
});

// ── Step 4: link the assist to the requester's concurrent OUTBOUND call ─────
// Validated shape (owner's 2026-08-21 legs): a Field Ops rep on an OUTGOING
// patient call dials A_Q_Spanish for translation and nobody answers. agentBusy
// keys on the CALLEE ext, so that rep is invisible to the inbound matcher --
// the outbound index is what makes the link findable. Unique-match only, and
// an INBOUND match always wins.

function outboundPatientCallBy279(callId, connected, stop) {
  return [
    leg({ callId: callId, legId: 1, start: connected, connected: connected, stop: stop,
          direction: 'Outgoing', talk: '0:05:39', caller: '279',
          callerName: 'Marie (Muskaan) Jindal', callee: '19722224444',
          answered: 'Answered', dept: 'Field Operations (Market Activity)' }),
    // The recording artifact that rides along -- talk=0, must never be treated
    // as evidence of anything.
    leg({ callId: callId, legId: 2, start: connected, stop: stop, direction: 'Internal',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: 'CallRecording',
          dept: 'Field Operations (Market Activity)' }),
  ];
}
function assistAbandon279(callId, start, stop) {
  return leg({ callId: callId, legId: 1, start: start, connected: start, stop: stop,
               direction: 'Internal', callTime: '0:05:09', caller: '279',
               callerName: 'Marie (Muskaan) Jindal', callee: '138', calleeName: 'A_Q_Spanish',
               missed: 'Missed', abandoned: 'Abandoned',
               dept: 'Field Operations (Market Activity)' });
}

test('Step 4: an assist placed during an OUTBOUND call links to that call', function () {
  const recs = build(
    outboundPatientCallBy279('840001', '08/21/2026 07:14:29', '08/21/2026 07:20:09').concat([
      assistAbandon279('840900', '08/21/2026 07:14:57', '08/21/2026 07:20:07'),
    ]));
  const ir = rec(recs, '840900');
  assert.ok(ir, 'the assist abandon is still captured for the receiving queue');
  assert.equal(ir.isInternal, true);
  assert.equal(ir.relatedCallId, '840001');
  assert.equal(ir.relatedCallKind, 'outbound', 'the drill must query outbound_calls, not inbound');
  assert.equal(ir.originAgent, 'Marie (Muskaan) Jindal');
});

test('Step 4: an INBOUND match wins over a concurrent outbound one', function () {
  // Same agent on BOTH a captured inbound and an outbound call across the
  // abandon. The handed-over customer is the stronger relationship.
  const recs = build(
    capturedInboundAnsweredBy215('840010').concat(
    outboundPatientCallBy279('840011', '06/04/2026 10:02:00', '06/04/2026 10:06:00')).concat([
      leg({ callId: '840901', legId: 1, start: '06/04/2026 10:03:00', connected: '06/04/2026 10:03:00',
            stop: '06/04/2026 10:03:40', direction: 'Internal', callTime: '0:00:40',
            caller: '215', callerName: 'Raymond (Ray) Mathews', callee: '260',
            calleeName: 'A_Q_Spanish', missed: 'Missed', abandoned: 'Abandoned', dept: 'CSR' }),
    ]));
  const ir = rec(recs, '840901');
  assert.equal(ir.relatedCallKind, 'inbound');
  assert.equal(ir.relatedCallId, '840010');
});

test('Step 4: never guesses -- two concurrent outbound calls leave it unlinked', function () {
  const recs = build(
    outboundPatientCallBy279('840020', '08/21/2026 07:14:00', '08/21/2026 07:21:00').concat(
    outboundPatientCallBy279('840021', '08/21/2026 07:14:10', '08/21/2026 07:21:10')).concat([
      assistAbandon279('840902', '08/21/2026 07:14:57', '08/21/2026 07:20:07'),
    ]));
  const ir = rec(recs, '840902');
  assert.ok(ir.relatedCallId == null, 'ambiguous -> no link, no guess');
  assert.ok(ir.relatedCallKind == null);
});

test('Step 4: a non-overlapping outbound call is not linked', function () {
  const recs = build(
    outboundPatientCallBy279('840030', '08/21/2026 09:00:00', '08/21/2026 09:05:00').concat([
      assistAbandon279('840903', '08/21/2026 07:14:57', '08/21/2026 07:20:07'),
    ]));
  assert.ok(rec(recs, '840903').relatedCallId == null,
    'the requester must have been on the call AT the assist time');
});

// The Step 4 validation instrument. Its whole value is that it CANNOT drift
// from production, because it runs the real record builder rather than a
// parallel implementation (the chain diagnostic's hand-written rule is what
// produced a temporally impossible "resolution").
test('previewOutboundAssistLinks: reports what capture WOULD store, via the real builder', function () {
  const rows = [new Array(44).fill('HEADER')].concat(
    outboundPatientCallBy279('850001', '08/21/2026 07:14:29', '08/21/2026 07:20:09').concat([
      assistAbandon279('850900', '08/21/2026 07:14:57', '08/21/2026 07:20:07'),
      // A second assist with no concurrent call at all -> the honest residue.
      assistAbandon279('850901', '08/21/2026 15:00:00', '08/21/2026 15:02:00'),
    ]));
  const sheet = {
    getName: function () { return 'Call_Legs_2026-08-21'; },
    getDataRange: function () { return { getDisplayValues: function () { return rows; } }; },
  };
  h.state.spreadsheet = {
    getSheetByName: function (n) { return n === 'Call_Legs_2026-08-21' ? sheet : null; },
    getSheets: function () { return [sheet]; },
  };
  const logged = [];
  const realLogger = h.ctx.Logger;
  // Apps Script's Logger.log does %s substitution; a stub that merely joins
  // arguments would let a malformed format string pass unnoticed.
  h.ctx.Logger = { log: function (fmt) {
    const args = Array.prototype.slice.call(arguments, 1);
    let i = 0;
    logged.push(String(fmt).replace(/%s/g, function () { return String(args[i++]); }));
  } };
  try {
    h.call('previewOutboundAssistLinks', '2026-08-21');
  } finally {
    h.ctx.Logger = realLogger;
  }
  const all = logged.join('\n');
  assert.match(all, /LINKED to OUTBOUND call 850001/, 'the linked assist is named with its outbound call');
  assert.match(all, /Marie \(Muskaan\) Jindal/, 'the requester is named so a spot-check is possible');
  assert.match(all, /NOT LINKED/, 'the unlinked assist is reported, not hidden');
  assert.match(all, /2 internal assist record\(s\) -- 1 linked to an OUTBOUND call, 0 to an inbound call, 1 unlinked/);
  assert.match(all, /Nothing was written/, 'says plainly that it is read-only');
});

// ── Shared leg trees: one CDR root can hold two people's calls ───────────────
// A CDR "root" is a leg TREE, not a call. The owner's 2026-08-21 warm-transfer
// sample puts Margie's leg into A_Q_FieldOps and Marie's Outgoing leg to the
// customer under ONE root (1783983008517). `answered` used to be "any talk leg
// in the tree said Answered", so a sibling's external customer leg could mark a
// genuinely-abandoned internal assist as answered -- shrinking the exact
// population the path drill serves. Measured 2026-08-24: 170 of 185 internal
// records read `answered`, and 6 of 28 outbound-linked assists sat on a shared
// root. Fixed by scoping the talk test to the ORIGINATOR's own legs.

test('shared root: a sibling external talk leg no longer marks an assist answered', function () {
  const recs = build([
    // Margie (363) dials A_Q_FieldOps and gives up -- nobody internal answers.
    leg({ callId: '860001', legId: 1, start: '08/21/2026 07:30:22', connected: '08/21/2026 07:30:23',
          stop: '08/21/2026 07:31:52', direction: 'Internal', callTime: '0:01:30',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_FieldOps',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'Customer Success' }),
    // Under the SAME root: a different agent's answered call out to a customer.
    leg({ callId: '860001', legId: 4, start: '08/21/2026 07:31:52', connected: '08/21/2026 07:31:52',
          stop: '08/21/2026 07:33:48', direction: 'Outgoing', talk: '0:01:55',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '19454445555',
          answered: 'Answered', dept: 'Customer Success' }),
  ]);
  const r = rec(recs, '860001');
  assert.equal(r.isInternal, true);
  assert.equal(r.disposition, 'abandoned',
    "the sibling's customer leg is not an answer to Margie's queue call");
  assert.equal(r.abandonStage, 'queue');
  assert.equal(r.originAgent, 'Margie Ingay');
});

test('shared root: the ORIGINATOR being answered still reads answered', function () {
  const recs = build([
    leg({ callId: '860010', legId: 1, start: '08/21/2026 07:30:22', connected: '08/21/2026 07:30:23',
          stop: '08/21/2026 07:30:43', direction: 'Internal',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_FieldOps',
          answered: 'Answered', dept: 'Customer Success' }),
    // The queue delivered her to Marie -- caller ext IS the originator's.
    leg({ callId: '860010', legId: 2, start: '08/21/2026 07:30:43', connected: '08/21/2026 07:30:43',
          stop: '08/21/2026 07:33:48', direction: 'Internal', talk: '0:03:04',
          caller: '363', callerName: 'Margie Ingay', callee: '279',
          calleeName: 'Marie (Muskaan) Jindal', answered: 'Answered', dept: 'Customer Success' }),
    leg({ callId: '860010', legId: 4, start: '08/21/2026 07:31:52', connected: '08/21/2026 07:31:52',
          stop: '08/21/2026 07:33:48', direction: 'Outgoing', talk: '0:01:55',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '19454445555',
          answered: 'Answered', dept: 'Customer Success' }),
  ]);
  assert.equal(rec(recs, '860010').disposition, 'answered');
});

test('shared root: the queue-fronted delivery leg matches on the CALLER NAME arm', function () {
  // The delivery leg renders CALLER as "CallQueue (144)" -- the ext arm cannot
  // see the originator, so the name arm is what keeps this from false-negating
  // into a phantom abandon.
  const recs = build([
    leg({ callId: '860020', legId: 1, start: '08/21/2026 07:30:22', connected: '08/21/2026 07:30:23',
          stop: '08/21/2026 07:30:43', direction: 'Internal',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_FieldOps',
          abandoned: 'Abandoned', dept: 'Customer Success' }),
    leg({ callId: '860020', legId: 2, parent: '860020', start: '08/21/2026 07:30:43',
          connected: '08/21/2026 07:30:43', stop: '08/21/2026 07:33:48', direction: 'Internal',
          talk: '0:03:04', caller: 'CallQueue (144)', callerName: 'Margie Ingay', callee: '279',
          calleeName: 'Marie (Muskaan) Jindal', answered: 'Answered', dept: 'Customer Success' }),
  ]);
  assert.equal(rec(recs, '860020').disposition, 'answered',
    'the queue-fronted delivery leg still counts as the originator being answered');
});

test('external inbound records keep the whole-tree answered test (byte-identical)', function () {
  // Every leg of an external inbound descends from the one incoming caller, so
  // the scoping must not reach them -- the callee-side talk leg has a CALLER
  // that is the customer, not the originator.
  const recs = build(capturedInboundAnsweredBy215('860030'));
  const r = rec(recs, '860030');
  assert.equal(r.isInternal, false);
  assert.equal(r.disposition, 'answered');
});

test('shared root: a fan-out leg carrying Abandoned still yields an abandon', function () {
  // The originator's own leg is not flagged; the queue's fan-out leg is. The
  // scoped search must fall back rather than downgrade this to `missed`.
  const recs = build([
    leg({ callId: '860040', legId: 1, start: '08/04/2026 14:20:15', connected: '08/04/2026 14:20:16',
          stop: '08/04/2026 14:21:59', direction: 'Internal', callTime: '0:01:43',
          caller: '270', callerName: 'Sonia Santos', callee: '383',
          calleeName: 'A_Q_Eligibility_MM&R', missed: 'Missed', dept: 'Patient Intake - Supplies' }),
    leg({ callId: '860041', legId: 1, parent: '860040', start: '08/04/2026 14:20:16',
          stop: '08/04/2026 14:20:26', direction: 'Internal', callTime: '0:00:10',
          caller: 'CallQueue (383)', callee: '283', calleeName: 'Felisha Casey',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'Patient Intake - Mobility/DME' }),
  ]);
  assert.equal(rec(recs, '860040').disposition, 'abandoned',
    'the fallback keeps the abandon; only the PREFERENCE is originator-scoped');
});

test('previewOutboundAssistLinks: counts the shared-root overlap and the drill population', function () {
  // Root 870001 is BOTH an assist (Margie -> A_Q_FieldOps) and an outbound call
  // (Marie's leg to the customer), so the assist below links to a root that is
  // itself an assist record. That is the overlap the counter exists to measure.
  const rows = [new Array(44).fill('HEADER')].concat([
    leg({ callId: '870001', legId: 1, start: '08/21/2026 07:30:22', connected: '08/21/2026 07:30:23',
          stop: '08/21/2026 07:31:52', direction: 'Internal', callTime: '0:01:30',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_FieldOps',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'Customer Success' }),
    leg({ callId: '870001', legId: 4, start: '08/21/2026 07:30:00', connected: '08/21/2026 07:30:00',
          stop: '08/21/2026 07:40:00', direction: 'Outgoing', talk: '0:10:00',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '19454445555',
          answered: 'Answered', dept: 'Customer Success' }),
    // Marie's own assist, placed while that outgoing leg was live.
    assistAbandon279('870900', '08/21/2026 07:32:00', '08/21/2026 07:34:00'),
  ]);
  const sheet = {
    getName: function () { return 'Call_Legs_2026-08-21'; },
    getDataRange: function () { return { getDisplayValues: function () { return rows; } }; },
  };
  h.state.spreadsheet = {
    getSheetByName: function (n) { return n === 'Call_Legs_2026-08-21' ? sheet : null; },
    getSheets: function () { return [sheet]; },
  };
  const logged = [];
  const realLogger = h.ctx.Logger;
  h.ctx.Logger = { log: function (fmt) {
    const args = Array.prototype.slice.call(arguments, 1);
    let i = 0;
    logged.push(String(fmt).replace(/%s/g, function () { return String(args[i++]); }));
  } };
  try {
    h.call('previewOutboundAssistLinks', '2026-08-21');
  } finally {
    h.ctx.Logger = realLogger;
  }
  const all = logged.join('\n');
  assert.match(all, /LINKED to OUTBOUND call 870001/);
  assert.match(all, /\*\* SHARED ROOT: 870001 is ALSO an assist record in this run/,
    'the overlap is named inline on the offending line, not just tallied');
  assert.match(all, /by Margie Ingay -> A_Q_FieldOps/,
    'the shared root is described so it can be spot-checked');
  assert.match(all, /Shared-root overlap: 1 of 1 OUTBOUND links/);
  assert.match(all, /Drill population: 2 abandoned \(1 of them linked/,
    'the abandon population is reported separately from the answered noise');
});

test('shared root: the originator is the earliest QUEUE leg, not the earliest leg', function () {
  // A colleague's leg under the same root starts FIRST. legs[0] would name
  // them as the requester (and scope the disposition test to them); the leg
  // that dialed the queue is the one that placed this call.
  const recs = build([
    leg({ callId: '860050', legId: 4, start: '08/21/2026 07:30:00', connected: '08/21/2026 07:30:00',
          stop: '08/21/2026 07:40:00', direction: 'Outgoing', talk: '0:10:00',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '19454445555',
          answered: 'Answered', dept: 'Field Operations (Market Activity)' }),
    leg({ callId: '860050', legId: 1, start: '08/21/2026 07:30:22', connected: '08/21/2026 07:30:23',
          stop: '08/21/2026 07:31:52', direction: 'Internal', callTime: '0:01:30',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_FieldOps',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'Customer Success' }),
  ]);
  const r = rec(recs, '860050');
  assert.equal(r.originAgent, 'Margie Ingay', 'the queue leg names the requester');
  assert.equal(r.originDept, 'Customer Success');
  assert.equal(r.disposition, 'abandoned');
});

// P22 (broad-scan 2026-08-27, the shared-leg-tree rule's fourth field pair):
// on an internal-origin tree, abandonedOnHold read legs[0] (which can be a
// SIBLING's leg after a warm-transfer merge) and holdSeconds took the max
// across ALL legs -- so the assist record could inherit a colleague's
// customer's hold/disc-on-hold state. Both now scope to the REQUESTER's own
// legs (icLegFromOriginator_), with a fallback to the old inputs when no
// originator leg matches so the fields can never blank out.
test('shared root: a sibling leg\'s hold/disc-on-hold no longer leaks onto the assist record', function () {
  const recs = build([
    // Margie's genuinely un-held queue call (the requester).
    leg({ callId: '870001', legId: 1, start: '08/21/2026 07:30:22', connected: '08/21/2026 07:30:23',
          stop: '08/21/2026 07:31:52', direction: 'Internal', callTime: '0:01:30',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_FieldOps',
          missed: 'Missed', abandoned: 'Abandoned', dept: 'Customer Success' }),
    // A sibling's customer leg under the SAME root, parked 2 min and
    // dropped on hold -- the colleague's customer's state, not Margie's.
    leg({ callId: '870001', legId: 4, start: '08/21/2026 07:31:52', connected: '08/21/2026 07:31:52',
          stop: '08/21/2026 07:33:48', direction: 'Outgoing', talk: '0:01:55',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '19454445555',
          answered: 'Answered', holdDur: '0:02:00', callerDisc: 'TRUE', dept: 'Customer Success' }),
  ]);
  const r = rec(recs, '870001');
  assert.equal(r.isInternal, true);
  assert.equal(r.abandonedOnHold, false, "the sibling's disc-on-hold is not Margie's");
  assert.equal(r.holdSeconds, 0, "the sibling's 2-minute hold is not Margie's");
  // External inbound records keep the old whole-tree semantics (every leg
  // there descends from the one caller) -- pinned by the earlier
  // 'abandoned IN QUEUE while held' test above.
});

// PIPE-13 (broad-scan 2026-10-12, the P22 rule's last two fields): final_dept
// and the wait's end point read the FIRST answered talk leg across the whole
// tree, so on an internal-origin record a sibling's earlier answer (a warm
// transfer merging two people's legs) supplied both. They now read the
// requester's own legs, the scope `answered` already used.
test('PIPE-13: a sibling\'s earlier answer no longer sets the assist record\'s final dept or wait', function () {
  const recs = build([
    // A colleague's call out to a customer, answered first under the same root.
    leg({ callId: '880001', legId: 4, start: '08/21/2026 07:30:00', connected: '08/21/2026 07:30:05',
          stop: '08/21/2026 07:40:00', direction: 'Outgoing', talk: '0:09:55',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '19454445555',
          answered: 'Answered', dept: 'Field Operations (Market Activity)' }),
    // Margie dials the queue...
    leg({ callId: '880001', legId: 1, start: '08/21/2026 07:30:20', connected: '08/21/2026 07:30:21',
          stop: '08/21/2026 07:31:00', direction: 'Internal', callTime: '0:00:40',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_Billing',
          dept: 'Customer Success' }),
    // ...and the Billing agent picks it up 40 s later.
    leg({ callId: '880001', legId: 2, start: '08/21/2026 07:30:21', connected: '08/21/2026 07:31:00',
          stop: '08/21/2026 07:33:00', direction: 'Internal', talk: '0:02:00',
          caller: '363', callerName: 'Margie Ingay', callee: '150', calleeName: 'Bill Agent',
          answered: 'Answered', dept: 'Billing' }),
  ]);
  const r = rec(recs, '880001');
  assert.equal(r.isInternal, true);
  assert.equal(r.disposition, 'answered');
  assert.equal(r.finalDept, 'Billing', "Margie's call was answered by Billing, not the colleague's Field Ops leg");
  // The wait ENDS at Margie's own answer (07:31:00, not the sibling's 07:30:05)
  // and, since WS-1, STARTS at her queue leg (07:30:20, not the sibling's 07:30:00).
  assert.equal(r.waitSeconds, 40, "Margie's queue leg 07:30:20 -> her answer 07:31:00");
});

// WS-1 (owner 2026-10-12, the Batch 8 follow-on): an internal-origin record's
// wait STARTS at the requester's queue leg. legs[0] can be a colleague's leg
// that began minutes earlier under the same root, which counted their whole
// conversation as queue wait. call_start / call_date keep the earliest leg.
const WS_SHARED_TREE = function (answered) {
  return [
    // Marie talks to her customer for 12 minutes.
    leg({ callId: '890001', legId: 4, start: '08/21/2026 07:00:00', connected: '08/21/2026 07:00:04',
          stop: '08/21/2026 07:12:00', direction: 'Outgoing', talk: '0:11:56',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '19454445555', calleeName: 'DOE JANE',
          answered: 'Answered', dept: 'Field Operations (Market Activity)' }),
    // Margie's leg into the Billing queue under the same root.
    leg({ callId: '890001', legId: 1, start: '08/21/2026 07:12:00', connected: '08/21/2026 07:12:01',
          stop: answered ? '08/21/2026 07:12:30' : '08/21/2026 07:13:30', direction: 'Internal',
          callTime: answered ? '0:00:30' : '0:01:30',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_Billing',
          missed: answered ? '-' : 'Missed', abandoned: answered ? '-' : 'Abandoned', dept: 'Customer Success' }),
  ].concat(answered ? [
    leg({ callId: '890001', legId: 2, start: '08/21/2026 07:12:01', connected: '08/21/2026 07:12:30',
          stop: '08/21/2026 07:15:00', direction: 'Internal', talk: '0:02:30',
          caller: '363', callerName: 'Margie Ingay', callee: '150', calleeName: 'Bill Agent',
          answered: 'Answered', dept: 'Billing' }),
  ] : []);
};

test('WS-1: the wait starts at the requester\'s queue leg; the record keeps its clock', function () {
  const ans = rec(build(WS_SHARED_TREE(true)), '890001');
  assert.equal(ans.disposition, 'answered');
  assert.equal(ans.waitSeconds, 30, "07:12:00 queue leg -> 07:12:30 answer, not Marie's 07:00:00 start (750 s)");
  assert.equal(ans.callStart, '07:00:00', 'call_start still keys on the earliest leg');
  assert.equal(ans.callDate, '2026-08-21');
  const ab = rec(build(WS_SHARED_TREE(false)), '890001');
  assert.equal(ab.disposition, 'abandoned');
  assert.equal(ab.waitSeconds, 90, '07:12:00 queue leg -> 07:13:30 hang-up, not 810 s');
});

test('WS-1 diag: the before/after scratch fields only appear when asked for, and external records agree', function () {
  const plain = rec(build(WS_SHARED_TREE(true)), '890001');
  assert.ok(!('_waitFirstLeg' in plain), 'the capture never carries the scratch fields to Neon');
  const diag = h.call('buildInboundCallRecords_', WS_SHARED_TREE(true), { waitDiag: true })
    .filter((r) => r.callId === '890001')[0];
  assert.equal(diag._waitFirstLeg, 750);
  assert.equal(diag.waitSeconds, 30);
  assert.equal(diag._waitOldStartLeg, 'Marie (Muskaan) Jindal -> (external number) @ 07:00:00',
    'the customer is never named, not even by CNAM');
  assert.equal(diag._waitNewStartLeg, 'Margie Ingay -> A_Q_Billing @ 07:12:00');
  assert.equal(h.call('icWaitLegLabel_', leg({ callId: '1', legId: 1, start: '08/21/2026 07:00:00', direction: 'Incoming',
      caller: '12145550000', callerName: 'SMITH JOHN', callee: '144', calleeName: 'A_Q_Billing' })),
    '(external party) -> A_Q_Billing @ 07:00:00', 'an external CALLER is never named either');
  const ext = h.call('buildInboundCallRecords_', [
    leg({ callId: '891001', legId: 1, start: '06/04/2026 11:00:00', stop: '06/04/2026 11:00:20', direction: 'Incoming', caller: '12145550000', callee: '999', calleeName: 'Introduction - New' }),
    leg({ callId: '891001', legId: 2, start: '06/04/2026 11:00:20', connected: '06/04/2026 11:01:05', stop: '06/04/2026 11:03:00', direction: 'Incoming', caller: '12145550000', callee: '214', calleeName: 'Maria G', talk: '0:01:55', answered: 'Answered', dept: 'CSR' }),
  ], { waitDiag: true })[0];
  assert.equal(ext.waitSeconds, 65);
  assert.equal(ext._waitFirstLeg, 65, 'an external record measures the same both ways');
});

test('WS-1 preview: before vs after per record, external check, Neon state, no customer identity', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const header = [new Array(44).fill('h')];
  const unchanged = [
    leg({ callId: '892001', legId: 1, start: '08/21/2026 09:00:00', connected: '08/21/2026 09:00:01',
          stop: '08/21/2026 09:00:45', direction: 'Internal', callTime: '0:00:45',
          caller: '363', callerName: 'Margie Ingay', callee: '144', calleeName: 'A_Q_Billing', dept: 'Customer Success' }),
    leg({ callId: '892001', legId: 2, start: '08/21/2026 09:00:01', connected: '08/21/2026 09:00:45',
          stop: '08/21/2026 09:02:00', direction: 'Internal', talk: '0:01:15',
          caller: '363', callerName: 'Margie Ingay', callee: '150', calleeName: 'Bill Agent', answered: 'Answered', dept: 'Billing' }),
  ];
  const external = [
    leg({ callId: '893001', legId: 1, start: '08/21/2026 10:00:00', connected: '08/21/2026 10:00:20',
          stop: '08/21/2026 10:03:00', direction: 'Incoming', caller: '12145550000', callerName: 'SMITH JOHN',
          callee: '214', calleeName: 'Maria G', talk: '0:02:40', answered: 'Answered', dept: 'CSR' }),
  ];
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Call_Legs_2026-08-21': header.concat(WS_SHARED_TREE(true), unchanged, external) } });
  const saved = { conn: h.ctx.getReachableNeonConn_, log: h.ctx.Logger };
  const logged = [];
  h.ctx.Logger = { log: function () { logged.push(Array.from(arguments).join(' ')); } };
  h.ctx.getReachableNeonConn_ = function () {
    return { createStatement: function () { return {
      setQueryTimeout: queryTimeout(),
      executeQuery: function () { let n = 0; return { next: () => n++ === 0,
        getString: () => JSON.stringify([['2026-08-21', '890001', 750], ['2026-08-21', '892001', 44]]), close: () => {} }; },
      close: function () {} }; }, close: function () {} };
  };
  let out;
  try { out = JSON.parse(JSON.stringify(h.call('previewInternalWaitStart', '2026-08-21'))); }
  finally { h.ctx.getReachableNeonConn_ = saved.conn; h.ctx.Logger = saved.log; }
  assert.deepEqual([out.internal, out.unchanged, out.changed, out.suspect], [2, 1, 1, 0]);
  assert.deepEqual([out.external, out.externalChanged], [1, 0]);
  assert.equal(out.rows.length, 1, 'only the changed record is listed');
  const row = out.rows[0];
  assert.deepEqual([row.callId, row.before, row.after, row.kind], ['890001', 750, 30, 'CHANGED']);
  assert.equal(row.neon, '750s (old)', 'Neon still holds the pre-deploy value until the date is re-imported');
  assert.equal(out.neonOld, 1);
  const all = logged.join('\n');
  assert.match(all, /wait BEFORE 750s {2}AFTER 30s {2}\(-720s\)/);
  assert.match(all, /before started at: Marie \(Muskaan\) Jindal -> \(external number\) @ 07:00:00/);
  assert.match(all, /after starts at: {3}Margie Ingay -> A_Q_Billing @ 07:12:00/);
  assert.match(all, /SUSPECT 0(?!\d)/);
  assert.match(all, /External records: 1 \| changed 0 \(expected 0\)/);
  assert.ok(!/2145550000|19454445555|SMITH|DOE JANE/.test(all), 'no customer number or name is logged');
});


// ---- Batch 5 (broad-scan 2026-09-17): P-6 / P-9 / P-11 ----------------------

test('P-11: a leg whose CALLEE is an external number carries its CNAM as INITIALS in the journey', function () {
  const impNw = loadGas({ project: 'cdr-import', files: ['neonWrite.js'] });
  h.ctx.cdrMaskExternalName_ = impNw.ctx.cdrMaskExternalName_;   // the IMP-12 rule, same project
  const legs = [
    leg({ callId: '700001', legId: 1, start: '06/04/2026 10:36:07', stop: '06/04/2026 10:36:25', direction: 'Incoming', caller: '12159998888', callerName: 'DOE JANE', callee: '108', calleeName: 'A_Q_Intake' }),
    leg({ callId: '700001', legId: 2, start: '06/04/2026 10:37:06', stop: '06/04/2026 10:39:24', direction: 'Incoming', caller: '12159998888', callee: '12145550199', calleeName: 'SMITH JOHN', talk: '0:02:00', answered: 'Answered' }),
    leg({ callId: '700001', legId: 3, start: '06/04/2026 10:39:30', stop: '06/04/2026 10:40:00', direction: 'Incoming', caller: '12159998888', callee: '214', calleeName: 'Maria G', talk: '0:00:20', answered: 'Answered' }),
  ];
  const j = h.call('icBuildJourney_', legs);
  assert.equal(j[0].name, 'A_Q_Intake', 'a queue keeps its name');
  assert.equal(j[1].name, 'S.J.', 'an external callee\'s CNAM is reduced to initials (a forward / transfer out)');
  assert.equal(j[2].name, 'Maria G', 'an internal callee (an agent) keeps their name');
  assert.ok(!JSON.stringify(j).includes('SMITH'), 'no raw external name reaches the journey JSON');
});

test('P-9: the inbound writer runs its DDL in AUTOCOMMIT before the transaction opens', function () {
  const seq = [];
  h.ctx.getReachableNeonConn_ = function () {
    return {
      setAutoCommit: function (v) { seq.push('AUTOCOMMIT:' + v); },
      createStatement: function () { return { execute: function (sql) { seq.push(sql.slice(0, 30)); return true; }, close: function () {} }; },
      commit: function () { seq.push('COMMIT'); }, rollback: function () {}, close: function () {},
    };
  };
  h.call('writeInboundCallsToNeon', L2_ROWS, { authoritative: true });
  const iAuto = seq.indexOf('AUTOCOMMIT:false');
  const ddl = seq.map(function (s, i) { return /^(CREATE TABLE|ALTER TABLE)/.test(s) ? i : -1; }).filter(function (i) { return i >= 0; });
  const iDel = seq.findIndex(function (s) { return /^DELETE FROM inbound_calls/.test(s); });
  assert.ok(ddl.length >= 8 && ddl.every(function (i) { return i < iAuto; }), 'CREATE TABLE + every ADD COLUMN precede setAutoCommit(false)');
  assert.ok(iAuto < iDel, 'the authoritative DELETE + INSERT stay inside the transaction');
});

test('P-6: the transfer-path preview masks the caller CNAM before it reaches a log line', function () {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'inboundCalls.js'), 'utf8');
  const i = src.indexOf('// P-6 (broad-scan 2026-09-17)');
  assert.ok(i > 0, 'the P-6 block exists');
  const block = src.slice(i, i + 700);
  assert.ok(/cdrMaskExternalName_\(cn\)/.test(block), 'the caller name goes through the IMP-12 initials rule');
  assert.ok(!/caller = String\(l\[IC_COL\.CALLER_NAME\] \|\| ''\)\.trim\(\);/.test(src), 'the verbatim capture is gone');
});

// S2C-5 / S2C-1 (owner 2026-09-28): the READ-ONLY leg-shape probe's pure core.
// Counts only -- the probe must never surface a number, name or call id.
test('callLegShapeTally_: counts direct forks per agent and the answer-leg shape', function () {
  const maps = { extToAgent: { '101': { name: 'Anna', dept: 'CSR' }, '102': { name: 'Bob', dept: 'CSR' } },
                 queueExtSet: new Set(['103']) };
  const rows = [
    // Answered queue call, agent visible as CALLEE (ext 101).
    leg({ callId: '810001', legId: 1, start: '06/04/2026 10:00:00', direction: 'Incoming', caller: '12145550001', callee: '103', calleeName: 'A_Q_CSR', answered: 'Answered' }),
    leg({ callId: '810002', legId: 1, parent: '810001', start: '06/04/2026 10:00:10', connected: '06/04/2026 10:00:15', stop: '06/04/2026 10:02:00', direction: 'Incoming', caller: '12145550001', callee: '101', calleeName: 'Anna', answered: 'Answered', talk: '0:01:45', dept: 'CSR' }),
    // Answered queue call where the ONLY talk leg is the agent's Outgoing leg.
    leg({ callId: '820001', legId: 1, start: '06/04/2026 11:00:00', direction: 'Incoming', caller: '12145550002', callee: '103', calleeName: 'A_Q_CSR', answered: 'Answered' }),
    leg({ callId: '820002', legId: 1, parent: '820001', start: '06/04/2026 11:00:10', connected: '06/04/2026 11:00:12', stop: '06/04/2026 11:03:00', direction: 'Outgoing', caller: '102', callee: '12145550002', calleeName: 'J Doe', answered: 'Answered', talk: '0:02:48', dept: 'CSR' }),
    // Direct call to Anna that ALSO forked under a second call id at the same second.
    leg({ callId: '830001', legId: 1, start: '06/04/2026 12:00:00', direction: 'Incoming', caller: '12145550003', callee: '101', missed: 'Missed' }),
    leg({ callId: '830002', legId: 1, parent: '830001', start: '06/04/2026 12:00:00', direction: 'Incoming', caller: '12145550003', callee: '101', missed: 'Missed' }),
    // Plain direct call to Bob, one call id.
    leg({ callId: '840001', legId: 1, start: '06/04/2026 13:00:00', direction: 'Incoming', caller: '12145550004', callee: '102', answered: 'Answered', talk: '0:00:30' }),
  ];
  const out = h.call('callLegShapeTally_', rows, maps);
  assert.equal(out.direct.pairs, 2);
  assert.equal(out.direct.multiCidPairs, 1, "Anna's direct call rang her under two call ids");
  assert.equal(out.direct.multiCidSameStart, 1);
  assert.equal(out.answer.calleeExtAnswer, 2, 'the queue call + Bob\'s answered direct call (also a captured inbound)');
  assert.equal(out.answer.onlyExternalCallee, 1);
  assert.equal(out.answer.onlyExternalCalleeCallerExt, 1);
  const flat = JSON.stringify(out);
  assert.ok(!/2145550|J Doe|8[1-4]000[12]/.test(flat), 'counts only: no number, name or call id');
});

// TT-1 (broad-scan 2026-11-24): the DQE build credits the S2C-1 talk leg only
// when it sits at the TOP level (no parent call id) and names a caller; the
// probe says how many of the outgoing-only answers have that shape.
test('TT-1: callLegShapeTally_ counts the outgoing-only answers the DQE fallback can reach', function () {
  const maps = { extToAgent: { '102': { name: 'Bob', dept: 'CSR' } }, queueExtSet: new Set(['103']) };
  const call = function (root, childLeg) {
    return [
      leg({ callId: root, legId: 1, start: '06/04/2026 11:00:00', direction: 'Incoming', caller: '12145550002', callee: '103', calleeName: 'A_Q_CSR', answered: 'Answered' }),
      leg(Object.assign({ callId: root + 'b', legId: 1, start: '06/04/2026 11:00:10', connected: '06/04/2026 11:00:12', stop: '06/04/2026 11:03:00',
        direction: 'Outgoing', caller: '102', callee: '12145550002', calleeName: 'J Doe', answered: 'Answered', talk: '0:02:48', dept: 'CSR' }, childLeg)),
    ];
  };
  // A child leg (parent id set): out of the DQE build's reach.
  const child = h.call('callLegShapeTally_', call('820001', { parent: '820001', callerName: 'Bob' }), maps);
  assert.equal(child.answer.onlyExternalCallee, 1);
  assert.equal(child.answer.onlyExternalCalleeTopLevelNamed, 0, 'a child leg is not reached');
  // The same leg with no caller name: not reached either.
  const unnamed = h.call('callLegShapeTally_', call('820001', { parent: '820001' }), maps);
  assert.equal(unnamed.answer.onlyExternalCalleeTopLevelNamed, 0);
  assert.ok(!/J Doe|Bob|2145550/.test(JSON.stringify(child)), 'counts only');
  // A leg of the ROOT call itself (same call id, no parent) naming its caller:
  // exactly the rows the DQE build's parent map holds -- reached.
  const top = h.call('callLegShapeTally_', call('820001', { callId: '820001', legId: 2, callerName: 'Bob' }), maps);
  assert.equal(top.answer.onlyExternalCallee, 1);
  assert.equal(top.answer.onlyExternalCalleeTopLevelNamed, 1, 'a top-level named leg is reached');
});

// ---- S2C-1 agentBusy half (owner's leg-shape probe, 2026-09-28) --------------
// 22 of 583 answered calls carried the answering agent ONLY on their own
// Outgoing talk leg: CALLEE = the customer's number (its CALLEE_NAME is the
// customer's CNAM), CALLER = the agent's extension. The matchers keyed on
// CALLEE, so those agents were invisible and their transfers never linked.
function capturedInboundAgentOnOutgoingOnly(callId, opts) {
  opts = opts || {};
  const rows = [
    leg({ callId: callId, legId: 1, start: '06/04/2026 09:59:50', stop: '06/04/2026 10:00:05', direction: 'Incoming', caller: '12145559999', callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820' }),
    leg({ callId: callId, legId: 3, start: '06/04/2026 10:00:05', connected: '06/04/2026 10:00:06', stop: '06/04/2026 10:05:00', direction: 'Outgoing', talk: '0:04:54', caller: '215', callerName: 'Raymond (Ray) Mathews', callee: '12145559999', calleeName: 'JANE Q CUSTOMER', answered: 'Answered', dept: 'CSR', parent: callId }),
  ];
  if (opts.alsoRingLeg) {
    // The SAME agent also on an Incoming answered leg of the SAME call -- the
    // shape the fix was held back for: two index entries, ONE call.
    rows.push(leg({ callId: callId, legId: 2, start: '06/04/2026 10:00:05', connected: '06/04/2026 10:00:05', stop: '06/04/2026 10:05:00', direction: 'Incoming', talk: '0:04:55', caller: '12145559999', callee: '215', calleeName: 'Raymond (Ray) Mathews', answered: 'Answered', dialIn: '19722281820', dept: 'CSR' }));
  }
  return rows;
}

test('S2C-1: an agent seen ONLY on their Outgoing talk leg is matched by CALLER ext -- and named from CALLER_NAME', function () {
  const recs = build(capturedInboundAgentOnOutgoingOnly('830001').concat([
    transferAbandonBy215('830900', '06/04/2026 10:03:00'),
  ]));
  const ir = rec(recs, '830900');
  assert.equal(ir.relatedCallId, '830001', 'the transfer now links back to the customer\'s call');
  const names = JSON.parse(JSON.stringify(ir.journey.map(function (e) { return e.kind + ':' + e.name; })));
  assert.deepEqual(names, ['queue:A_Q_CSR', 'answer:Raymond (Ray) Mathews', 'queue:A_Q_Spanish']);
  assert.ok(!/JANE/.test(JSON.stringify(recs)), 'the customer CNAM on that leg never reaches a record (PHI)');
  const r = rec(recs, '830001');
  assert.equal(r.journey[r.journey.length - 1].transfer, true, 'and the caller\'s journey gains the abandon');
});

test('S2C-1: the agent on BOTH a ring leg and their own talk leg of ONE call is still a UNIQUE match', function () {
  const recs = build(capturedInboundAgentOnOutgoingOnly('830002', { alsoRingLeg: true }).concat([
    transferAbandonBy215('830901', '06/04/2026 10:03:00'),
  ]));
  assert.equal(rec(recs, '830901').relatedCallId, '830002', 'two index entries, one call -- not ambiguous');
  const answer = rec(recs, '830901').journey.filter(function (e) { return e.kind === 'answer'; })[0];
  assert.equal(answer.name, 'Raymond (Ray) Mathews');
  assert.equal(answer.talk, 295, 'described by the CALLEE-identified leg, like every other record');
});

test('S2C-1: two DIFFERENT concurrent calls stay ambiguous under the per-call count', function () {
  const recs = build(capturedInboundAgentOnOutgoingOnly('830003')
    .concat(capturedInboundAnsweredBy215('830004'))
    .concat([transferAbandonBy215('830902', '06/04/2026 10:03:00')]));
  assert.ok(rec(recs, '830902').relatedCallId == null, 'never guesses between two calls');
});

test('S2C-1: the Round-16b concurrent-call link also sees the Outgoing-only agent, counted per call', function () {
  const recs = build(capturedInboundAgentOnOutgoingOnly('830005', { alsoRingLeg: true }).concat([
    // ext 215 dials A_Q_Sales while on the call; nobody answers (not an
    // abandon, so it takes the Round-16b context link, not R11-N).
    leg({ callId: '830905', legId: 1, start: '06/04/2026 10:02:00', stop: '06/04/2026 10:02:30', direction: 'Internal', caller: '215', callerName: 'Raymond (Ray) Mathews', callee: '300', calleeName: 'A_Q_Sales', missed: 'Missed' }),
  ]));
  assert.equal(rec(recs, '830905').relatedCallId, '830005');
});

test('S2C-1: icAnswerLegAgent_ -- CALLEE normally, CALLER on an external-callee leg, nothing when both ends are external', function () {
  const inc = leg({ callId: 'x', legId: 1, start: '06/04/2026 10:00:00', direction: 'Incoming', caller: '12145559999', callee: '215', calleeName: 'Ray' });
  const out = leg({ callId: 'x', legId: 2, start: '06/04/2026 10:00:00', direction: 'Outgoing', caller: '215', callerName: 'Ray', callee: '12145559999', calleeName: 'JANE Q CUSTOMER' });
  const ext2ext = leg({ callId: 'x', legId: 3, start: '06/04/2026 10:00:00', direction: 'Outgoing', caller: '19725551234', callee: '12145559999', calleeName: 'JANE Q CUSTOMER' });
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('icAnswerLegAgent_', inc))), { ext: '215', name: 'Ray', viaCallee: true });
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('icAnswerLegAgent_', out))), { ext: '215', name: 'Ray', viaCallee: false });
  assert.equal(h.call('icAnswerLegAgent_', ext2ext), null);
});

// ── IXT-1 (owner 2026-10-27): a transfer / consult to a PERSON ─────────────
// The owner's 10/26 legs (customer number swapped by the owner): Daniel (352)
// answers a CSR call, tries Nash (242) -- missed, voicemail -- then reaches
// him on a forked call named in Transfer To Call ID; Nash takes the caller.
const IXT_D = '10/26/2026 ';
const IXT_CUST = '12542223333';
function ixtCustomerCall(extra) {
  return [
    leg({ callId: '1783985478661', legId: 1, start: IXT_D + '9:31:08', stop: IXT_D + '9:31:25', direction: 'Incoming', caller: IXT_CUST, callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
    leg({ callId: '1783985478661', legId: 2, start: IXT_D + '9:31:25', stop: IXT_D + '9:32:15', direction: 'Incoming', caller: IXT_CUST, callee: '9999', calleeName: 'Normal Call Menu - New', dialIn: '19722281820' }),
    leg({ callId: '1783985478661', legId: 3, start: IXT_D + '9:32:15', stop: IXT_D + '9:32:36', direction: 'Incoming', caller: IXT_CUST, callee: '103', calleeName: 'A_Q_CSR', dialIn: '19722281820' }),
    leg({ callId: '1783985478661', legId: 4, start: IXT_D + '9:32:36', connected: IXT_D + '9:32:36', stop: IXT_D + '9:41:37', direction: 'Incoming', talk: '0:09:00', callTime: '0:09:00',
          caller: IXT_CUST, callerName: 'John Doe', callee: '352', calleeName: 'Daniel (Dishant) Sahani', to: (extra && extra.to) || '1783985479687',
          dialIn: '19722281820', answered: 'Answered', holdDur: '0:06:04', dept: 'Customer Success' }),
    leg({ callId: '1783985478661', legId: 5, start: IXT_D + '9:32:37', stop: IXT_D + '9:41:35', direction: 'Internal', callTime: '0:08:58', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: 'CallRecording (620)', calleeName: 'N/A', dept: 'Customer Success' }),
  ];
}
function ixtMissedAttempt(id, start, calleeExt, calleeName) {
  const p = start.split(':').map(Number);
  const t = p[0] * 3600 + p[1] * 60 + p[2] + 16;
  const stopFirst = Math.floor(t / 3600) + ':' + String(Math.floor(t / 60) % 60).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
  return [
    leg({ callId: id, legId: 1, start: IXT_D + start, stop: IXT_D + stopFirst, direction: 'Internal', callTime: '0:00:15', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: calleeExt, calleeName: calleeName, missed: 'Missed', dept: 'Customer Success' }),
    leg({ callId: id, legId: 2, start: IXT_D + stopFirst, stop: IXT_D + stopFirst, direction: 'Internal', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: calleeExt, calleeName: calleeName, dept: 'Customer Success' }),
    leg({ callId: id, legId: 3, start: IXT_D + stopFirst, connected: IXT_D + stopFirst, stop: IXT_D + stopFirst, direction: 'Internal', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: 'Voicemail (' + calleeExt + ')', calleeName: calleeName, missed: 'Missed', dept: 'Customer Success' }),
  ];
}
function ixtForkedTransfer() {
  const id = '1783985479687';
  return [
    leg({ callId: id, legId: 1, start: IXT_D + '9:37:45', connected: IXT_D + '9:37:53', stop: IXT_D + '9:37:54', direction: 'Internal', callTime: '0:00:08', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: 'CallForking (242)', calleeName: 'Nash (Nitin) Parashar', dept: 'Customer Success' }),
    leg({ callId: id, legId: 2, start: IXT_D + '9:37:54', connected: IXT_D + '9:37:54', stop: IXT_D + '9:46:32', direction: 'Internal', talk: '0:08:37', callTime: '0:08:37', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: '242', calleeName: 'Nash (Nitin) Parashar', answered: 'Answered', dept: 'Customer Success' }),
    leg({ callId: id, legId: 3, start: IXT_D + '9:37:55', stop: IXT_D + '9:41:38', direction: 'Internal', callTime: '0:03:42', caller: '242', callerName: 'Nash (Nitin) Parashar', callee: 'CallRecording (595)', calleeName: 'N/A', dept: 'Customer Success' }),
    leg({ callId: id, legId: 4, start: IXT_D + '9:41:38', connected: IXT_D + '9:41:38', stop: IXT_D + '9:46:32', direction: 'Outgoing', talk: '0:04:54', callTime: '0:04:54', caller: '242', callerName: 'Nash (Nitin) Parashar', callee: IXT_CUST, answered: 'Answered', dept: 'Customer Success' }),
    leg({ callId: id, legId: 5, start: IXT_D + '9:41:38', stop: IXT_D + '9:46:32', direction: 'Internal', callTime: '0:04:53', caller: '242', callerName: 'Nash (Nitin) Parashar', callee: 'CallRecording (352)', calleeName: 'N/A', dept: 'Customer Success' }),
  ];
}
const ixtAdded = (r) => JSON.parse(JSON.stringify(r.journey.filter((e) => e.transfer)));

test('IXT-1: the owner\'s call gains the missed attempt, the consult and Nash taking the caller -- in time order, journey only', function () {
  const alone = rec(build(ixtCustomerCall()), '1783985478661');
  const stats = {};
  const recs = h.call('buildInboundCallRecords_', ixtCustomerCall()
    .concat(ixtMissedAttempt('1783985479241', '9:34:55', '242', 'Nash (Nitin) Parashar'))
    .concat(ixtForkedTransfer()), { ixtStats: stats });
  assert.equal(recs.length, 1, 'the internal calls are still not records of their own');
  const r = rec(recs, '1783985478661');
  assert.deepEqual(ixtAdded(r), [
    { t: '09:34:55', name: 'Nash (Nitin) Parashar', kind: 'leg', missed: true, transfer: true, secs: 16, voicemail: true },
    { t: '09:37:54', name: 'Nash (Nitin) Parashar', kind: 'answer', talk: 224, transfer: true, consult: true },
    { t: '09:41:38', name: 'Nash (Nitin) Parashar', kind: 'answer', talk: 294, transfer: true, handover: true, secs: 294 },
  ]);
  const ts = r.journey.map((e) => e.t);
  assert.deepEqual(ts, ts.slice().sort(), 'merged in time order');
  ['disposition', 'finalDept', 'waitSeconds', 'holdSeconds', 'entryQueue', 'numQueues', 'numTransfers', 'firstAgent'].forEach((k) => {
    assert.deepEqual(r[k], alone[k], k + ' never moves');
  });
  assert.equal(stats.linked, 1);
  assert.equal(stats.timing, 1);
  assert.equal(stats.calls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(stats.attemptsPerCall)), { 1: 1, 2: 0, '3+': 0 });
  assert.ok(!JSON.stringify(r.journey).includes('2542223333'), 'no caller number in the journey');
});

test('IXT-1: recording legs are no longer journey steps (the "(unknown) 0:08:58" row)', function () {
  const r = rec(build(ixtCustomerCall()), '1783985478661');
  assert.ok(!r.journey.some((e) => e.name === '(unknown)'), JSON.stringify(r.journey));
  assert.equal(r.journey.length, 4);
});

test('IXT-1: keyed on the CALLER -- a second attempt to another teammate is its own event', function () {
  const r = rec(build(ixtCustomerCall({ to: 'N/A' })
    .concat(ixtMissedAttempt('1783985479241', '9:34:55', '242', 'Nash (Nitin) Parashar'))
    .concat(ixtMissedAttempt('1783985479300', '9:36:10', '250', 'Nicolas (Nitin) Ghonasgi'))), '1783985478661');
  assert.deepEqual(ixtAdded(r).map((e) => [e.t, e.name, !!e.missed]),
    [['09:34:55', 'Nash (Nitin) Parashar', true], ['09:36:10', 'Nicolas (Nitin) Ghonasgi', true]]);
});

test('IXT-1: an unlinked answered consult shows with its whole talk; nothing is added after the agent\'s leg ended', function () {
  const consult = [leg({ callId: 'C1', legId: 1, start: IXT_D + '9:35:00', connected: IXT_D + '9:35:02', stop: IXT_D + '9:36:02', direction: 'Internal', talk: '0:01:00', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: '250', calleeName: 'Nicolas (Nitin) Ghonasgi', answered: 'Answered' })];
  const late = ixtMissedAttempt('L1', '9:45:00', '242', 'Nash (Nitin) Parashar');   // Daniel's leg ended 9:41:37
  const r = rec(build(ixtCustomerCall({ to: 'N/A' }).concat(consult).concat(late)), '1783985478661');
  assert.deepEqual(ixtAdded(r), [{ t: '09:35:02', name: 'Nicolas (Nitin) Ghonasgi', kind: 'answer', talk: 60, transfer: true, consult: true }]);
});

test('IXT-1: the agent on TWO captured calls at once is ambiguous -- nothing is guessed', function () {
  const other = [leg({ callId: '1783985478999', legId: 1, start: IXT_D + '9:33:00', connected: IXT_D + '9:33:00', stop: IXT_D + '9:40:00', direction: 'Incoming', talk: '0:07:00', caller: '12145550001', callee: '352', calleeName: 'Daniel (Dishant) Sahani', answered: 'Answered', dept: 'Customer Success' })];
  const stats = {};
  const recs = h.call('buildInboundCallRecords_', ixtCustomerCall({ to: 'N/A' }).concat(other)
    .concat(ixtMissedAttempt('1783985479241', '9:34:55', '242', 'Nash (Nitin) Parashar')), { ixtStats: stats });
  recs.forEach((r) => assert.equal(ixtAdded(r).length, 0, r.callId));
  assert.equal(stats.ambiguous, 1);
});

test('IXT-1: a group that reached an outside number, or a queue, is not attached by timing', function () {
  const outside = ixtMissedAttempt('O1', '9:34:55', '242', 'Nash (Nitin) Parashar').concat([
    leg({ callId: 'O1', legId: 4, start: IXT_D + '9:35:30', connected: IXT_D + '9:35:30', stop: IXT_D + '9:36:00', direction: 'Outgoing', talk: '0:00:30', caller: '352', callee: '18005550100', answered: 'Answered' })]);
  const queue = [leg({ callId: 'Q1', legId: 1, start: IXT_D + '9:36:30', stop: IXT_D + '9:36:40', direction: 'Internal', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: '138', calleeName: 'A_Q_Spanish' })];
  const stats = {};
  const recs = h.call('buildInboundCallRecords_', ixtCustomerCall({ to: 'N/A' }).concat(outside).concat(queue), { ixtStats: stats });
  assert.equal(ixtAdded(rec(recs, '1783985478661')).length, 0);
  assert.equal(stats.outsideSkipped, 1);
});

test('IXT-1: a Transfer To naming the call\'s OWN id is not a transfer', function () {
  const r = rec(build(ixtCustomerCall({ to: '1783985478661' })), '1783985478661');
  assert.equal(ixtAdded(r).length, 0);
});

test('IXT-1: the diagnostic\'s fold sums days and keeps at most five samples', function () {
  let t = h.call('icIxtFoldStats_', null, null);
  for (let i = 0; i < 3; i++) {
    t = h.call('icIxtFoldStats_', t, { calls: 2, linked: 1, timing: 3, ambiguous: 1, twoCalls: 1, outsideSkipped: 0,
      attemptsPerCall: { 1: 1, 2: 0, '3+': 1 }, sinceConnect: { '<2m': 2, '30m+': 1 },
      samples: { linked: ['a' + i, 'b' + i], timing: ['c' + i] } }, 10);
  }
  t = JSON.parse(JSON.stringify(t));
  assert.equal(t.days, 3);
  assert.equal(t.captured, 30);
  assert.equal(t.timing, 9);
  assert.deepEqual(t.attemptsPerCall, { 1: 3, 2: 0, '3+': 3 });
  assert.equal(t.samples.linked.length, 5);
  assert.equal(t.twoCalls, 3);
  assert.deepEqual(t.sinceConnect, { '<2m': 6, '2-10m': 0, '10-30m': 0, '30m+': 3 });
  const line = h.call('icIxtStatsLine_', t, t.captured);
  assert.match(line, /placed after the call had been connected <2m 6, 2-10m 0, 10-30m 0, 30m\+ 3/);
  assert.match(line, /agent on an inbound AND an outbound call at once 3/);
});

test('IXT-1 / OXT-1: the editor wrapper runs the diagnostic over every held date', function () {
  const real = h.ctx.diagnosePersonTransfers;
  let got = null;
  h.ctx.diagnosePersonTransfers = function (d) { got = d; return 'ok'; };
  try {
    assert.equal(h.ctx.diagnosePersonTransfersAllDates(), 'ok');
    assert.equal(got, 'all');
  } finally { h.ctx.diagnosePersonTransfers = real; }
});

// QF-1 (owner 2026-10-28): the owner's 10/26 call -- the queue and its first
// ring start in the same second and 8x8 gave the ring the lower leg id.
test('QF-1: a queue is listed before the agent it rang in the same second', function () {
  const D = '10/26/2026 ';
  const recs = build([
    leg({ callId: 'Q1', legId: 1, start: D + '11:16:59', stop: D + '11:17:15', direction: 'Incoming', caller: '12145550123', callee: '999', calleeName: 'Website Introduction' }),
    leg({ callId: 'Q1', legId: 2, start: D + '11:17:37', stop: D + '11:17:47', direction: 'Incoming', caller: '12145550123', callee: '231', calleeName: 'Adrian (Ankit) Sharma', missed: 'Missed' }),
    leg({ callId: 'Q1', legId: 3, start: D + '11:17:37', stop: D + '11:18:04', direction: 'Incoming', caller: '12145550123', callee: '300', calleeName: 'A_Q_Sales' }),
    leg({ callId: 'Q1', legId: 4, start: D + '11:17:47', stop: D + '11:17:57', direction: 'Incoming', caller: '12145550123', callee: '232', calleeName: 'Alex (Abhijeet) Gujral', missed: 'Missed' }),
    leg({ callId: 'Q1', legId: 5, start: D + '11:18:04', connected: D + '11:18:04', stop: D + '11:20:57', direction: 'Incoming', talk: '0:02:53', caller: '12145550123', callee: '233', calleeName: 'Jemima John', answered: 'Answered' }),
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(rec(recs, 'Q1').journey.map((e) => e.name))),
    ['Website Introduction', 'A_Q_Sales', 'Adrian (Ankit) Sharma', 'Alex (Abhijeet) Gujral', 'Jemima John']);
});

test('QF-1: the reorder is a stable partition inside one second only', function () {
  const ev = (t, name, kind) => ({ t: t, name: name, kind: kind || 'leg' });
  const out = h.call('icQueueFirstWithinSecond_', [
    ev('10:00:00', 'IVR'), ev('10:00:05', 'Ann'), ev('10:00:05', 'Bob'), ev('10:00:05', 'A_Q_One', 'queue'),
    ev('10:00:05', 'A_Q_Two', 'queue'), ev('10:00:09', 'Cal', 'answer'), ev('10:00:09', 'A_Q_Three', 'queue')]);
  assert.deepEqual(JSON.parse(JSON.stringify(out)).map((e) => e.name),
    ['IVR', 'A_Q_One', 'A_Q_Two', 'Ann', 'Bob', 'A_Q_Three', 'Cal']);
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('icQueueFirstWithinSecond_', []))), []);
});

// HOH-0 (owner 2026-10-28): the owner's 10/19 call -- flagged "hung up on hold"
// though the caller then talked to CSR for 4:26. The only hold (1 s) and the
// flag sit on the TRANSFERRING Sales agent's leg.
function hohCall(extra) {
  const D = '10/19/2026 ';
  const id = 'H1';
  return [
    leg({ callId: id, legId: 1, start: D + '09:09:03', stop: D + '09:09:47', direction: 'Incoming', caller: '12145550123', callee: '999', calleeName: 'Website Introduction' }),
    leg({ callId: id, legId: 2, start: D + '09:09:47', stop: D + '09:10:22', direction: 'Incoming', caller: '12145550123', callee: '300', calleeName: 'A_Q_Sales' }),
    leg({ callId: id, legId: 3, start: D + '09:10:22', connected: D + '09:10:22', stop: D + '09:11:37', direction: 'Incoming', talk: '0:01:14',
          caller: '12145550123', callee: '231', calleeName: 'Peter (Praneeth) Gummadi', answered: 'Answered', holdDur: '0:00:01', callerDisc: 'TRUE' }),
    leg({ callId: id, legId: 4, start: D + '09:11:36', stop: D + '09:11:54', direction: 'Incoming', caller: '12145550123', callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId: id, legId: 5, start: D + '09:11:54', connected: D + '09:11:54', stop: (extra && extra.endCamila) || D + '09:16:21', direction: 'Incoming',
          talk: (extra && extra.camTalk) || '0:04:26', caller: '12145550123', callee: '240', calleeName: 'Camila (Cheshta) Bhutani',
          answered: (extra && extra.camAnswered === false) ? '-' : 'Answered', missed: (extra && extra.camAnswered === false) ? 'Missed' : '-',
          callerDisc: (extra && extra.camFlag) ? 'TRUE' : 'N/A', holdDur: (extra && extra.camFlag) ? '0:00:30' : '0:00:00' }),
  ];
}

test('HOH-0: a flag on the transferring agent\'s leg, then someone answered -- answeredAfter', function () {
  const legs = hohCall();
  const shape = JSON.parse(JSON.stringify(h.call('icHoldHangupShape_', legs)));
  assert.equal(shape.cls, 'answeredAfter');
  assert.equal(shape.flaggedLegHeld, true);
  assert.equal(shape.flaggedLegAnswered, true);
  const st = JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', legs)));
  assert.equal(st.captured, 1);
  assert.equal(st.flagged, 1);
  assert.equal(st.answeredFlagged, 1);
  assert.deepEqual(st.byClass, { final: 0, answeredAfter: 1, unansweredAfter: 0 });
  assert.deepEqual(st.samples.answeredAfter, ['H1']);
});

test('HOH-0: the flag on the call\'s last leg is a real hang-up on hold -- final', function () {
  const shape = h.call('icHoldHangupShape_', hohCall({ camFlag: true }));
  assert.equal(shape.cls, 'final', 'the LAST flagged leg decides');
});

test('HOH-0: the call went on but nobody answered -- unansweredAfter', function () {
  const shape = h.call('icHoldHangupShape_', hohCall({ camAnswered: false, camTalk: '0:00:00', endCamila: '10/19/2026 09:12:30' }));
  assert.equal(shape.cls, 'unansweredAfter');
  assert.equal(h.call('icHoldHangupShape_', hohCall().map((r) => { const c = r.slice(); c[34] = 'N/A'; return c; })), null, 'no flag, no shape');
});

// HOH-0b (the owner's first run read 135 of 135 `final`): a WARM transfer
// continues under the call the transferring leg names in Transfer To (col P)
// -- the owner's 10/22 shape: the caller's leg to the Sales agent is flagged
// and points at call W, where the agent consults a colleague and the
// colleague's Outgoing leg to the caller's number is the hand-over.
function hohWarm(o) {
  o = o || {};
  const D = '10/22/2026 ';
  const C = '18115550123';
  const rows = [
    leg({ callId: 'R1', legId: 1, start: D + '08:56:20', stop: D + '08:56:27', direction: 'Incoming', caller: C, callee: '173', calleeName: 'A_Q_Sales' }),
    leg({ callId: 'R1', legId: 2, start: D + '08:56:27', connected: D + '08:56:27', stop: D + '08:58:25', direction: 'Incoming', talk: '0:01:57',
          caller: C, callee: '215', calleeName: 'Percy (Praveen) Shukla', answered: 'Answered', holdDur: '0:00:54', callerDisc: 'TRUE',
          to: o.noLink ? 'N/A' : 'W1' }),
    leg({ callId: 'W1', legId: 1, start: D + '08:57:16', connected: D + '08:57:16', stop: D + '09:00:16', direction: 'Internal', talk: '0:02:59',
          caller: '215', callerName: 'Percy (Praveen) Shukla', callee: '297', calleeName: 'Julienne Inaanuran', answered: 'Answered' }),
  ];
  if (!o.consultOnly) {
    rows.push(leg({ callId: 'W1', legId: 2, start: D + '08:58:26', connected: D + '08:58:26', stop: D + '09:00:16', direction: 'Outgoing',
      talk: o.handTalk || '0:01:50', caller: '297', callerName: 'Julienne Inaanuran', callee: C, answered: o.handTalk === '0:00:00' ? '-' : 'Answered' }));
  }
  rows.push(leg({ callId: 'W1', legId: 3, start: D + '08:58:27', stop: D + '09:00:16', direction: 'Internal', caller: '297', callee: 'CallRecording (215)' }));
  return rows;
}

test('HOH-0b: a warm transfer continues under the Transfer To call -- answeredAfter, decided through the link', function () {
  const st = JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', hohWarm())));
  assert.equal(st.flagged, 1);
  assert.deepEqual(st.byClass, { final: 0, answeredAfter: 1, unansweredAfter: 0 });
  assert.equal(st.linkedCalls, 1);
  assert.deepEqual(st.viaLink, { answeredAfter: 1 });
  assert.equal(st.flaggedLegTransferTo, 1, 'the flagged leg itself names the Transfer To call');
  // The same legs without col P are what HOH-0 saw: final.
  const blind = JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', hohWarm({ noLink: true }))));
  assert.deepEqual(blind.byClass, { final: 1, answeredAfter: 0, unansweredAfter: 0 });
  assert.equal(blind.linkedCalls || 0, 0);
});

test('HOH-0b: a consult that never reached the caller is not a hand-over; a hand-over nobody talked on is unansweredAfter', function () {
  const consult = JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', hohWarm({ consultOnly: true }))));
  assert.deepEqual(consult.byClass, { final: 1, answeredAfter: 0, unansweredAfter: 0 },
    'the colleague-to-colleague leg outlasting the flag is the consult, not the caller');
  assert.equal(consult.linkedCalls, 1);
  const noTalk = JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', hohWarm({ handTalk: '0:00:00' }))));
  assert.deepEqual(noTalk.byClass, { final: 0, answeredAfter: 0, unansweredAfter: 1 });
  assert.deepEqual(noTalk.viaLink, { unansweredAfter: 1 });
});

test('HOH-0b: col P chains (a transfer of a transfer) up to the hop cap, without looping', function () {
  const D = '10/22/2026 ';
  const C = '18115550123';
  const rows = hohWarm({ consultOnly: true }).map((r) => r.slice());
  // W1's consult leg names W2, which holds the hand-over; W2 names R1 back (a loop).
  rows.filter((r) => r[0] === 'W1' && r[1] === 1)[0][15] = 'W2';
  rows.push(leg({ callId: 'W2', legId: 1, start: D + '08:59:00', connected: D + '08:59:00', stop: D + '09:03:00', direction: 'Outgoing',
    talk: '0:04:00', caller: '298', callee: C, answered: 'Answered', to: 'R1' }));
  const st = JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', rows)));
  assert.deepEqual(st.byClass, { final: 0, answeredAfter: 1, unansweredAfter: 0 });
  const linked = h.call('icHoldHangupLinkedLegs_', h.call('icGroupLegsByRoot_', rows), { R1: 'R1', W1: 'W1', W2: 'W2' }, 'R1');
  assert.equal(linked.length, 3, 'W1 (consult + recording) + W2 (1), R1 never re-added');
});

// NX-1 / NX-0 (owner 2026-10-29): the path's "N." bubble. A leg to an outside
// number with an N/A name went through the initials mask, so "N/A" printed as
// "N.". The two shapes the owner's legs show: the agent's own Outgoing leg to
// the caller beside their answer leg (a mirror), and -- on a warm transfer's
// new call -- the colleague's leg to the caller that lasts to the end while
// the next agent talks inside it (a carrier, the 10/22 call 1783985355961).
const NX_C = '18115550123';
function nxMirror(o) {
  o = o || {};
  const D = '10/22/2026 ';
  return [
    leg({ callId: 'M1', legId: 1, start: D + '08:00:00', stop: D + '08:00:10', direction: 'Incoming', caller: NX_C, callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId: 'M1', legId: 2, start: D + '08:00:10', connected: D + '08:00:10', stop: D + '08:03:10', direction: 'Incoming', talk: '0:03:00',
          caller: NX_C, callee: '240', calleeName: 'Camila (Cheshta) Bhutani', answered: 'Answered', dept: o.noInDept ? 'N/A' : 'Customer Success' }),
    leg({ callId: 'M1', legId: 3, start: D + '08:00:10', connected: D + '08:00:10', stop: D + '08:03:10', direction: 'Outgoing', talk: '0:03:00',
          caller: '240', callerName: 'Camila (Cheshta) Bhutani', callee: NX_C, calleeName: o.cnam || 'N/A', answered: 'Answered', dept: 'Customer Success' }),
  ];
}
function nxCarrier() {
  const D = '10/22/2026 ';
  return [
    leg({ callId: 'R0', legId: 1, start: D + '08:43:54', connected: D + '08:43:54', stop: D + '08:52:06', direction: 'Incoming', talk: '0:08:12',
          caller: NX_C, callee: '304', calleeName: 'Camila (Cheshta) Bhutani', answered: 'Answered', to: 'T1', dept: 'Customer Success' }),
    leg({ callId: 'T1', legId: 1, start: D + '08:47:01', connected: D + '08:47:01', stop: D + '08:56:20', direction: 'Internal', talk: '0:09:18',
          caller: '304', callee: '250', calleeName: 'Nicolas (Nitin) Ghonasgi', answered: 'Answered' }),
    leg({ callId: 'T1', legId: 2, start: D + '08:52:07', connected: D + '08:52:07', stop: D + '08:58:25', direction: 'Outgoing', talk: '0:06:17',
          caller: '250', callerName: 'Nicolas (Nitin) Ghonasgi', callee: NX_C, answered: 'Answered', dept: 'Customer Success' }),
    leg({ callId: 'T1', legId: 3, start: D + '08:56:20', stop: D + '08:56:27', direction: 'Incoming', caller: NX_C, callee: '173', calleeName: 'A_Q_PAP' }),
    leg({ callId: 'T1', legId: 4, start: D + '08:56:27', connected: D + '08:56:27', stop: D + '08:58:25', direction: 'Incoming', talk: '0:01:57',
          caller: NX_C, callee: '215', calleeName: 'Percy (Praveen) Shukla', answered: 'Answered', dept: 'Inside Sales' }),
  ];
}

test('NX-1: the agent\'s leg to the caller reads "(caller)", never "N." -- blank name or a CNAM alike', function () {
  const names = (rows, id) => rec(build(rows), id).journey.map((e) => e.name);
  assert.deepEqual(JSON.parse(JSON.stringify(names(nxMirror(), 'M1'))), ['A_Q_CSR', 'Camila (Cheshta) Bhutani', '(caller)']);
  assert.deepEqual(JSON.parse(JSON.stringify(names(nxMirror({ cnam: 'MIRAMACE HEALTH' }), 'M1')))[2], '(caller)',
    'the caller\'s own CNAM is not shown as initials either');
  assert.ok(names(nxCarrier(), 'T1').indexOf('(caller)') !== -1);
  assert.ok(names(nxCarrier(), 'T1').indexOf('N.') === -1);
});

test('NX-1: a different outside number reads "(external number)" when blank, initials when named; outbound gets the marker too', function () {
  const D = '10/22/2026 ';
  const rows = nxMirror().slice(0, 2).concat([
    leg({ callId: 'M1', legId: 4, start: D + '08:03:10', connected: D + '08:03:12', stop: D + '08:05:00', direction: 'Incoming', talk: '0:01:48',
          caller: NX_C, callee: '13125550000', calleeName: 'N/A', answered: 'Answered' }),
    leg({ callId: 'M1', legId: 5, start: D + '08:05:00', connected: D + '08:05:01', stop: D + '08:06:00', direction: 'Incoming', talk: '0:00:59',
          caller: NX_C, callee: '13125550001', calleeName: 'Acme Pharmacy', answered: 'Answered' })]);
  const j = rec(build(rows), 'M1').journey.map((e) => e.name);
  assert.deepEqual(JSON.parse(JSON.stringify(j.slice(2))), ['(external number)', 'A.P.']);
  // Outbound passes no caller number: the dialled party's blank name is the marker
  // obInstantDerivedRing_ reads first (OutboundReport.gs).
  const ob = h.call('icBuildJourney_', [leg({ callId: 'O1', legId: 1, start: D + '09:00:00', connected: D + '09:00:20', stop: D + '09:02:00',
    direction: 'Outgoing', talk: '0:01:40', caller: '240', callee: NX_C, calleeName: 'N/A', answered: 'Answered' })]);
  assert.equal(ob[0].name, '(external number)');
});

test('HOH-1: the capture stamps the step whose Incoming leg carries the hold hang-up flag, and only that one', function () {
  const rows = nxMirror().map((r) => r.slice());
  rows[1][34] = 'TRUE';   // Camila's Incoming answer leg: the caller hung up while she held them
  rows[2][34] = 'TRUE';   // the Outgoing leg never counts (not the caller's leg)
  const j = JSON.parse(JSON.stringify(rec(build(rows), 'M1').journey));
  assert.deepEqual(j.map((e) => !!e.holdHangup), [false, true, false]);
  assert.equal(j[1].name, 'Camila (Cheshta) Bhutani');
  // The outbound capture's journeys are never stamped.
  assert.equal(h.call('icBuildJourney_', [rows[1]])[0].holdHangup, undefined);
});

test('NX-0: the agent\'s own leg to the caller beside their answer leg is a mirror; which leg sets the department is reported', function () {
  const st = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxMirror())));
  assert.equal(st.calls, 1);
  assert.equal(st.legs, 1);
  assert.deepEqual(st.byClass, { mirror: 1 });
  assert.equal(st.fromAgent, 1);
  assert.equal(st.blankName, 1);
  assert.equal(st.onlyAnswer, 0, 'the agent\'s Incoming leg answers the call too');
  assert.equal(st.decidesDept, 0, 'the Incoming answer leg comes first');
  const noDept = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxMirror({ noInDept: true }))));
  assert.equal(noDept.decidesDept, 1, 'with no Departments on the answer leg, the mirror sets the final department');
  assert.deepEqual(st.samples.mirror, ['M1']);
});

test('NX-0: the warm-transfer leg that spans the next agent\'s talk to the end is a carrier, on a transfer-target call', function () {
  const st = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxCarrier())));
  assert.deepEqual(st.byClass, { carrier: 1 });
  assert.equal(st.xferTarget, 1);
  assert.deepEqual(st.shapes, { 'Outgoing / carrier / transfer target': 1 });
  // Cut it short of the end: then it is the only record of that talk.
  const rows = nxCarrier().map((r) => r.slice());
  rows.filter((r) => r[0] === 'T1' && r[1] === 2)[0][4] = '10/22/2026 08:56:20';
  const alone = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', rows)));
  assert.deepEqual(alone.byClass, { alone: 1 });
});

test('NX-0: a forward to a different outside number is otherNumber; the line names every class and no number', function () {
  const D = '10/22/2026 ';
  const rows = nxMirror().slice(0, 2).concat([leg({ callId: 'M1', legId: 4, start: D + '08:03:10', connected: D + '08:03:12', stop: D + '08:05:00',
    direction: 'Incoming', talk: '0:01:48', caller: NX_C, callee: '13125550000', calleeName: 'N/A', answered: 'Answered' })]);
  const st = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', rows)));
  assert.deepEqual(st.byClass, { otherNumber: 1 });
  assert.equal(st.fromAgent, 0);
  const line = h.call('icOutsideLegLine_', JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxMirror()))));
  assert.match(line, /a second record of the agent's own answer 1, spanning a warm transfer to the end 0, the only record of that talk 0, a different outside number 0/);
  assert.ok(!/555/.test(line) && !/8115/.test(line));
});

// NX-0b (owner 2026-10-30): the owner's sample 1783985223405 -- an "inbound"
// call with no wait whose only step was the agent's 1-second leg to the
// caller, then the same agent's OUTBOUND call to that number 5 s later.
function nxClick(o) {
  o = o || {};
  const D = '10/19/2026 ';
  const rows = [];
  if (o.menu) rows.push(leg({ callId: 'P1', legId: 0, start: D + '15:21:50', stop: D + '15:22:30', direction: 'Incoming', caller: NX_C, callee: '999', calleeName: 'Introduction - New' }));
  rows.push(
    leg({ callId: 'P1', legId: 1, start: D + '15:22:30', stop: D + '15:22:33', direction: 'Incoming', caller: NX_C, callee: '244', calleeName: 'David (Dhruv) Mishra' }),
    leg({ callId: 'P1', legId: 2, start: D + '15:22:31', connected: D + '15:22:32', stop: D + '15:22:33', direction: 'Outgoing', talk: '0:00:01',
          caller: '244', callerName: 'David (Dhruv) Mishra', callee: NX_C, answered: 'Answered', dept: 'Inside Sales - Power Mobility' }));
  if (!o.noOutbound) rows.push(leg({ callId: 'O1', legId: 1, start: D + (o.obAt || '15:22:38'), connected: D + '15:22:45', stop: D + '15:24:40',
    direction: 'Outgoing', talk: '0:01:55', caller: '244', callerName: 'David (Dhruv) Mishra', callee: NX_C, answered: 'Answered' }));
  return rows;
}

test('NX-0b: no menu or queue, then the same agent\'s outbound call to that number seconds later -- click-to-dial', function () {
  const st = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxClick())));
  assert.deepEqual(st.byClass, { alone: 1 });
  assert.equal(st.onlyAnswer, 1, 'today the call counts as answered only through this leg');
  assert.deepEqual(st.alone.byVerdict, { clickToDial: 1, ringBackOnly: 0, afterRealInbound: 0 });
  assert.equal(st.alone.followedByOutbound, 1);
  assert.equal(st.alone.gap['10s or less'], 1);
  assert.equal(st.alone.talk['1-5s'], 1);
  assert.deepEqual(st.alone.samples.clickToDial, ['P1']);
});

test('NX-0b: no outbound call after it is ringBackOnly; one past the 2-minute window does not count; a menu first is afterRealInbound', function () {
  const none = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxClick({ noOutbound: true }))));
  assert.deepEqual(none.alone.byVerdict, { clickToDial: 0, ringBackOnly: 1, afterRealInbound: 0 });
  const late = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxClick({ obAt: '15:24:40' }))));
  assert.deepEqual(late.alone.byVerdict, { clickToDial: 0, ringBackOnly: 1, afterRealInbound: 0 }, '127 s after the leg ended');
  const mid = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxClick({ obAt: '15:23:30' }))));
  assert.equal(mid.alone.gap['11-60s'], 1);
  const menu = JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxClick({ menu: true }))));
  assert.deepEqual(menu.alone.byVerdict, { clickToDial: 0, ringBackOnly: 0, afterRealInbound: 1 });
  assert.equal(menu.alone.followedByOutbound, 1, 'the outbound call is still reported, whatever the verdict');
});

test('NX-0b: the line names every verdict and carries no number', function () {
  const line = h.call('icOutsideAloneLine_', JSON.parse(JSON.stringify(h.call('icOutsideLegsForGrid_', nxClick()))).alone);
  assert.match(line, /^1 legs that were the only record of talk with the caller -- click-to-dial .* 1, no menu or queue and no outbound call after 0, after a real inbound call \(through a menu or queue\) 0; followed by the same agent's outbound call to that number 1 \(10s or less 1, 11-60s 0, 61-120s 0 after the leg ended\); the leg's own talk -- none 0, 1-5s 1, 6-59s 0, 60s\+ 0$/);
  assert.ok(!/8115/.test(line));
});

test('HOH-0: the log line names every class and no number', function () {
  const line = h.call('icHoldHangupLine_', JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', hohCall()))));
  assert.match(line, /LAST 0 .*ANSWERED after it 1 .*unanswered 0/);
  assert.ok(!/2145550123/.test(line));
  const warm = h.call('icHoldHangupLine_', JSON.parse(JSON.stringify(h.call('icHoldHangupsForGrid_', hohWarm()))));
  assert.match(warm, /named a Transfer To call on 1, ended with Cause = Transfer on 0; flagged calls with a Transfer To link 1 \(decided through the link: answered after 1, unanswered after 0\)/);
  assert.ok(!/8115550123/.test(warm), 'no caller number in the line');
});

test('DID-5: a hand-over leg whose col Q is the outside party\'s OWN number never becomes the dial-in', function () {
  // The owner's call 1796368772296 shape: an employee calls out (col Q N/A),
  // then hands the outside party to a colleague -- 8x8 writes that leg with
  // the outside party as CALLER and their own number (no +1) in col Q.
  const recs = build([
    leg({ callId: '880001', legId: 1, start: '06/04/2026 11:00:00', stop: '06/04/2026 11:03:00', direction: 'Outgoing', caller: '150', callee: '+19039167672', talk: '0:02:50', answered: 'Answered', dept: 'Sales' }),
    leg({ callId: '880002', legId: 1, parent: '880001', start: '06/04/2026 11:03:00', stop: '06/04/2026 11:06:00', direction: 'Incoming', caller: '+19039167672', callee: '209', calleeName: 'Bob Smith', talk: '0:02:55', answered: 'Answered', dialIn: '9039167672', dept: 'Sales' }),
  ]);
  const r = rec(recs, '880001');
  assert.ok(r, 'the hand-over tree is captured (whether it should be is a separate question)');
  assert.equal(r.dialIn, null, 'the caller\'s own number is not a company line');
  // A col Q under 10 digits (an extension) is never a dial-in either.
  const s = rec(build([
    leg({ callId: '880010', legId: 1, start: '06/04/2026 12:00:00', stop: '06/04/2026 12:02:00', direction: 'Incoming', caller: '12145550000', callee: '209', calleeName: 'Bob Smith', talk: '0:01:50', answered: 'Answered', dialIn: '248', dept: 'Sales' }),
  ]), '880010');
  assert.equal(s.dialIn, null);
  // A real company line on the same shape still reads.
  const ok = rec(build([
    leg({ callId: '880020', legId: 1, start: '06/04/2026 12:00:00', stop: '06/04/2026 12:02:00', direction: 'Incoming', caller: '12145550000', callee: '209', calleeName: 'Bob Smith', talk: '0:01:50', answered: 'Answered', dialIn: '19722281820', dept: 'Sales' }),
  ]), '880020');
  assert.equal(ok.dialIn, '19722281820');
});

// ── CNH-5 (cycle 262 Batch 2, scan F53): the chain preview prints no caller ──
test('CNH-5: the chain preview shows a caller cell\'s SHAPE -- never a short number or a name', function () {
  const info = function (cell) { return JSON.parse(JSON.stringify(h.call('icChainCallerInfo_', cell))); };
  assert.deepEqual(info('+12145550123'), { kind: 'external', ext: '', show: '(external caller)' });
  assert.deepEqual(info('CallQueue (103)'), { kind: 'queue', ext: '103', show: 'CallQueue (103)' });
  assert.deepEqual(info('209'), { kind: 'ext', ext: '209', show: 'ext 209' });
  // The fall-through used to print the cell's first 24 characters.
  assert.deepEqual(info('5551234'), { kind: 'other', ext: '', show: '(7-digit number)' });
  assert.deepEqual(info('214555012'), { kind: 'other', ext: '', show: '(9-digit number)' });
  assert.deepEqual(info('SMITH JOHN'), { kind: 'other', ext: '', show: '(text, 10 chars)' });
  assert.deepEqual(info('Anonymous'), { kind: 'other', ext: '', show: '(anonymous)' });
  assert.deepEqual(info(''), { kind: 'other', ext: '', show: '(blank)' });
  assert.deepEqual(info(null), { kind: 'other', ext: '', show: '(blank)' });
  ['5551234', '214555012', 'SMITH JOHN'].forEach(function (cell) {
    assert.ok(!info(cell).show.includes(cell), 'the cell is not in what is printed: ' + cell);
  });
  // The preview uses this function and nothing else for a caller cell.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'inboundCalls.js'), 'utf8');
  const body = src.slice(src.indexOf('function previewInternalTransferChains('), src.indexOf('function previewInternalTransferChainsForDate('));
  assert.match(body, /var callerInfo = icChainCallerInfo_;/);
  assert.ok(!/raw\.slice\(0, 24\)/.test(src), 'the 24-character print is gone');
});
