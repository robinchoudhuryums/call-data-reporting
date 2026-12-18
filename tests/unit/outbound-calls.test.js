'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// buildOutboundCallRecords_ is pure. outboundCalls.js leans on inboundCalls.js
// for IC_COL + the ic* helpers (same-project flat global scope), so both files
// load together.
const h = loadGas({ project: 'cdr-import', files: ['inboundCalls.js', 'outboundCalls.js'] });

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
function build(rows) { return h.call('buildOutboundCallRecords_', rows); }

test('connected outbound: agent + dept + talk/ring captured, callee normalized', function () {
  const recs = build([
    leg({ callId: '900001', legId: 1, start: '07/22/2026 09:00:00', connected: '07/22/2026 09:00:12',
      stop: '07/22/2026 09:03:24', direction: 'Outgoing', talk: '0:03:12', caller: '214',
      callerName: 'Maria G', callee: '12145550123', answered: 'Answered', dept: 'CSR' }),
  ]);
  assert.equal(recs.length, 1);
  const r = recs[0];
  assert.equal(r.callId, '900001');
  assert.equal(r.callDate, '2026-07-22');
  assert.equal(r.callStart, '09:00:00');
  assert.equal(r.calleeNumber, '+12145550123');   // canonical form -> same hash space as inbound
  assert.equal(r.agentExt, '214');
  assert.equal(r.agentName, 'Maria G');
  assert.equal(r.department, 'CSR');
  assert.equal(r.connected, true);
  assert.equal(r.talkSeconds, 192);
  assert.equal(r.ringSeconds, 12);                // start -> connected
  assert.equal(r.attempts, 1);
});

test('unanswered outbound: connected=false, ring = start -> stop', function () {
  const recs = build([
    leg({ callId: '900002', legId: 1, start: '07/22/2026 10:00:00', stop: '07/22/2026 10:00:35',
      direction: 'Outgoing', caller: '305', callee: '+12145550999', missed: 'Missed', dept: 'Sales' }),
  ]);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].connected, false);
  assert.equal(recs[0].talkSeconds, 0);
  assert.equal(recs[0].ringSeconds, 35);
});

test('a group with ANY Incoming leg is inbound, never outbound (agent Outgoing talk leg excluded)', function () {
  // The answered-inbound-queue-call shape: the agent's own leg is 'Outgoing'
  // with talk>0 -- direction alone would misfile it as an outbound call.
  const recs = build([
    leg({ callId: '910001', legId: 1, start: '07/22/2026 11:00:00', stop: '07/22/2026 11:00:20',
      direction: 'Incoming', caller: '12145551111', callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId: '910001', legId: 2, start: '07/22/2026 11:00:20', connected: '07/22/2026 11:00:25',
      stop: '07/22/2026 11:04:00', direction: 'Outgoing', talk: '0:03:35', caller: '214',
      callee: '12145551111', answered: 'Answered', dept: 'CSR' }),
  ]);
  assert.equal(recs.length, 0);
});

test('internal-only groups (no external callee) produce no record', function () {
  const recs = build([
    leg({ callId: '920001', legId: 1, start: '07/22/2026 12:00:00', stop: '07/22/2026 12:01:00',
      direction: 'Outgoing', talk: '0:00:50', caller: '214', callee: '305',
      calleeName: 'Bob R', answered: 'Answered', dept: 'CSR' }),
  ]);
  assert.equal(recs.length, 0);
});

test('phone-shaped agent name is dropped (ext kept); journey masks the dialed number', function () {
  const recs = build([
    leg({ callId: '930001', legId: 1, start: '07/22/2026 13:00:00', connected: '07/22/2026 13:00:05',
      stop: '07/22/2026 13:01:00', direction: 'Outgoing', talk: '0:00:55', caller: '214',
      callerName: '+1 (214) 555-0100', callee: '12145550777', calleeName: '+1 214-555-0777',
      answered: 'Answered', dept: 'CSR' }),
  ]);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].agentName, null);
  assert.equal(recs[0].agentExt, '214');
  assert.ok(recs[0].journey.length >= 1);
  assert.equal(recs[0].journey[0].name, '(external number)');   // PHI mask, no raw number in Neon
});

test('re-dial legs in one group: attempts counted, first external callee identifies the call', function () {
  const recs = build([
    leg({ callId: '940001', legId: 1, start: '07/22/2026 14:00:00', stop: '07/22/2026 14:00:20',
      direction: 'Outgoing', caller: '214', callee: '12145550123', dept: 'CSR' }),
    leg({ callId: '940001', legId: 2, start: '07/22/2026 14:00:30', connected: '07/22/2026 14:00:36',
      stop: '07/22/2026 14:02:00', direction: 'Outgoing', talk: '0:01:24', caller: '214',
      callee: '12145550123', answered: 'Answered', dept: 'CSR' }),
  ]);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].attempts, 2);
  assert.equal(recs[0].connected, true);
  assert.equal(recs[0].talkSeconds, 84);
});

// ---- writer: authoritative replace + P-1 guard + hash inlining ---------------

function fakeConn(cap) {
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
const OB_ROWS = [
  leg({ callId: '900001', legId: 1, start: '07/22/2026 09:00:00', connected: '07/22/2026 09:00:12',
    stop: '07/22/2026 09:03:24', direction: 'Outgoing', talk: '0:03:12', caller: '214',
    callerName: 'Maria G', callee: '12145550123', answered: 'Answered', dept: 'CSR' }),
];

test('writer: authoritative DELETE precedes the upsert (same txn) + hash index DDL', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  delete h.state.props.HMAC_SECRET;
  h.call('writeOutboundCallsToNeon', OB_ROWS, { authoritative: true, expectedDateIso: '2026-07-22' });
  assert.ok(cap.executed.some(s => /CREATE INDEX IF NOT EXISTS idx_outbound_calls_callee_hash/.test(s)),
    'hash index created idempotently (no operator console step)');
  const delIdx = cap.executed.findIndex(s => /DELETE FROM outbound_calls/.test(s));
  const insIdx = cap.executed.findIndex(s => /INSERT INTO outbound_calls/.test(s));
  assert.ok(delIdx >= 0 && insIdx > delIdx, 'DELETE precedes the INSERT');
  assert.match(cap.executed[delIdx], /call_date IN \('2026-07-22'::date\)/);
  assert.equal(cap.commits, 1, 'delete + insert are atomic');
  // No HMAC_SECRET -> NULL callee_hash written (heals on re-import).
  assert.match(cap.executed[insIdx], /'2026-07-22'::date,'900001',NULL/);
});

test('writer P-1: stray-dated records are dropped; DELETE pinned to the expected date', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const stray = leg({ callId: '888888', legId: 1, start: '07/21/2026 23:50:00',
    stop: '07/21/2026 23:51:00', direction: 'Outgoing', talk: '0:00:40', caller: '305',
    callee: '12145550001', answered: 'Answered', dept: 'Sales' });
  h.call('writeOutboundCallsToNeon', OB_ROWS.concat([stray]),
    { authoritative: true, expectedDateIso: '2026-07-22' });
  const dels = cap.executed.filter(s => /DELETE FROM outbound_calls/.test(s));
  assert.equal(dels.length, 1);
  assert.match(dels[0], /call_date IN \('2026-07-22'::date\)/, 'only the expected date is deleted');
  assert.ok(!dels[0].includes('2026-07-21'), 'the stray date is never deleted');
  const ins = cap.executed.filter(s => /INSERT INTO outbound_calls/.test(s)).join('');
  assert.ok(!ins.includes('888888'), 'the stray record is dropped, not written');
});

test('C-1: an ALL-STRAY yield refuses the zero-record cleanup (wrong-day grid must not delete)', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const strayOnly = [
    leg({ callId: '888888', legId: 1, start: '07/21/2026 23:50:00',
      stop: '07/21/2026 23:51:00', direction: 'Outgoing', talk: '0:00:40', caller: '305',
      callee: '12145550001', answered: 'Answered', dept: 'Sales' }),
  ];
  const res = h.call('writeOutboundCallsToNeon', strayOnly,
    { authoritative: true, expectedDateIso: '2026-07-22' });
  assert.equal(res.allStray, true, 'refusal is reported to the caller');
  assert.equal(res.strayCount, 1);
  assert.equal(res.cleared, undefined, 'no cleanup happened');
  assert.equal((cap.executed || []).length, 0,
    'no statement ran -- the expected date\'s rows are untouched');
});

test('C-6: an ALL-UNPARSED yield refuses the zero-record cleanup (format drift must not delete)', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const unparsedOnly = [
    leg({ callId: '888889', legId: 1, start: '2026-07-22T09:50:00Z',
      stop: '2026-07-22T09:51:00Z', direction: 'Outgoing', talk: '0:00:40', caller: '305',
      callee: '12145550001', answered: 'Answered', dept: 'Sales' }),
  ];
  const res = h.call('writeOutboundCallsToNeon', unparsedOnly,
    { authoritative: true, expectedDateIso: '2026-07-22' });
  assert.equal(res.allUnparsed, true, 'refusal is reported to the caller');
  assert.equal(res.unparsedDropped, 1);
  assert.equal(res.cleared, undefined, 'no cleanup happened');
  assert.equal((cap.executed || []).length, 0,
    'no statement ran -- the expected date\'s rows are untouched');
});

test('writer: non-authoritative is upsert-only; HMAC secret inlines the 64-hex hash', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  h.state.props.HMAC_SECRET = 's';
  const HEX = 'ab'.repeat(32);
  h.ctx.cdrHashPhone_ = function (raw, secret) {
    assert.equal(raw, '+12145550123');
    assert.equal(secret, 's');
    return HEX;
  };
  h.call('writeOutboundCallsToNeon', OB_ROWS);
  assert.equal(cap.executed.filter(s => /DELETE FROM outbound_calls/.test(s)).length, 0);
  const ins = cap.executed.filter(s => /INSERT INTO outbound_calls/.test(s)).join('');
  assert.ok(ins.includes("'" + HEX + "'"), 'callee_hash inlined from cdrHashPhone_');
  assert.ok(ins.includes("'Maria G'"), 'agent name written');
  delete h.state.props.HMAC_SECRET;
  delete h.ctx.cdrHashPhone_;
});

test('writer: Neon unreachable -> clean skip status (never throws into the import)', function () {
  h.ctx.getReachableNeonConn_ = function () { return null; };
  const res = h.call('writeOutboundCallsToNeon', OB_ROWS, { authoritative: true, expectedDateIso: '2026-07-22' });
  assert.equal(res.inserted, 0);
  assert.ok(res.skipped > 0);
  assert.ok(!res.error);
});

// ---- F2: the zero-record authoritative cleanup ------------------------------
// outbound_calls has no sheet primary either, so a date whose legitimate
// outbound count is zero must still be able to shed phantom rows from an
// earlier import. Gated on a NON-EMPTY source (an unreadable grid must never
// trigger a delete).

// Inbound-shaped legs: real source rows that produce no OUTBOUND record
// (the group carries an Incoming leg, so gate 1 rejects it).
const F2_INBOUND_ONLY = [
  leg({ callId: '9100', legId: 1, start: '07/22/2026 09:00:00', stop: '07/22/2026 09:00:20',
        direction: 'Incoming', caller: '12145550000', callee: '103',
        calleeName: 'A_Q_CSR', answered: 'Answered', talk: '0:00:15' }),
];

test('F2: authoritative + source rows + zero outbound records -> DELETEs the expected date', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const res = h.call('writeOutboundCallsToNeon', F2_INBOUND_ONLY,
    { authoritative: true, expectedDateIso: '2026-07-22' });
  const del = (cap.executed || []).filter(s => /DELETE FROM outbound_calls/.test(s));
  assert.equal(del.length, 1, 'the stale date was cleared');
  assert.match(del[0], /call_date = '2026-07-22'::date/, 'scoped to the EXPECTED date only');
  assert.equal(res.inserted, 0);
  assert.ok(!(cap.executed || []).some(s => /INSERT INTO outbound_calls/.test(s)));
});

test('F2: an EMPTY source never deletes outbound rows', function () {
  const cap = {};
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const res = h.call('writeOutboundCallsToNeon', [],
    { authoritative: true, expectedDateIso: '2026-07-22' });
  assert.equal(res.inserted, 0);
  assert.equal(res.cleared, undefined, 'no cleanup attempted');
  assert.equal((cap.executed || []).length, 0, 'no statement ran at all');
});


test('P-9 (broad-scan 2026-09-17): the outbound writer runs its DDL in AUTOCOMMIT before the transaction opens', function () {
  const seq = [];
  h.ctx.getReachableNeonConn_ = function () {
    return {
      setAutoCommit: function (v) { seq.push('AUTOCOMMIT:' + v); },
      createStatement: function () { return { execute: function (sql) { seq.push(sql.slice(0, 30)); return true; }, close: function () {} }; },
      commit: function () { seq.push('COMMIT'); }, rollback: function () {}, close: function () {},
    };
  };
  delete h.state.props.HMAC_SECRET;
  h.call('writeOutboundCallsToNeon', OB_ROWS, { authoritative: true, expectedDateIso: '2026-07-22' });
  const iAuto = seq.indexOf('AUTOCOMMIT:false');
  const ddl = seq.map(function (s, i) { return /^(CREATE TABLE|CREATE INDEX)/.test(s) ? i : -1; }).filter(function (i) { return i >= 0; });
  const iDel = seq.findIndex(function (s) { return /^DELETE FROM outbound_calls/.test(s); });
  assert.equal(ddl.length, 2);
  assert.ok(ddl.every(function (i) { return i < iAuto; }), 'CREATE TABLE + CREATE INDEX precede setAutoCommit(false)');
  assert.ok(iAuto < iDel, 'the DELETE + INSERT stay inside the transaction');
});

// ING-6 (broad-scan 2026-09-23): the outbound backfill read the raw 15-min
// constant, ignoring the IC_BACKFILL_TIME_LIMIT_MS Script Property (P-3,
// Operator State #70) that the inbound backfill honours.
test('ING-6: backfillOutboundCalls honours the tunable IC_BACKFILL_TIME_LIMIT_MS budget', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Call_Legs_2026-09-01': [['CALL ID'], ['1']], 'Call_Legs_2026-09-02': [['CALL ID'], ['2']] } });
  const saved = { mirrored: h.ctx.ocFetchMirroredDates_, write: h.ctx.writeOutboundCallsToNeon };
  let writes = 0;
  h.ctx.ocFetchMirroredDates_ = function () { return {}; };
  h.ctx.writeOutboundCallsToNeon = function () { writes++; return { inserted: 1 }; };
  try {
    // A budget ALREADY spent (the property floor is 60 s; simulate elapsed time
    // by making the tunable read return a value the elapsed time exceeds).
    h.state.props.IC_BACKFILL_TIME_LIMIT_MS = '60000';
    const realNow = Date.now;
    let t = 1e12;
    h.ctx.Date.now = function () { t += 61000; return t; };
    let res;
    try { res = h.call('backfillOutboundCalls'); } finally { h.ctx.Date.now = realNow; }
    assert.match(res.stoppedEarly, /time budget reached at 2026-09-01/);
    assert.equal(writes, 0, 'stopped on the Script Property budget, not the 15-min constant');
  } finally {
    delete h.state.props.IC_BACKFILL_TIME_LIMIT_MS;
    h.ctx.ocFetchMirroredDates_ = saved.mirrored;
    h.ctx.writeOutboundCallsToNeon = saved.write;
  }
});

// PIPE-12 (broad-scan 2026-10-12): a second attempt that connected used to
// take its ring time from attempt 1's CONNECTED cell (a leg that never
// connected -- the value FO-1 found untrustworthy).
test('PIPE-12: a call connected on a LATER attempt measures ring on that attempt', function () {
  const recs = build([
    leg({ callId: '900010', legId: 1, start: '07/22/2026 11:00:00', connected: '07/22/2026 11:00:02',
      stop: '07/22/2026 11:00:40', direction: 'Outgoing', caller: '214', callee: '+12145550111', missed: 'Missed', dept: 'CSR' }),
    leg({ callId: '900011', legId: 2, start: '07/22/2026 11:01:00', connected: '07/22/2026 11:01:09',
      stop: '07/22/2026 11:04:00', direction: 'Outgoing', talk: '0:02:51', caller: '214', callee: '+12145550111',
      answered: 'Answered', parent: '900010', dept: 'CSR' }),
  ]);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].attempts, 2);
  assert.equal(recs[0].connected, true);
  assert.equal(recs[0].ringSeconds, 9, 'attempt 2 start -> its connect (pre-fix: 2, from attempt 1)');
  assert.equal(recs[0].callStart, '11:00:00', 'the call still starts at attempt 1');
});

// PIPE-15 (broad-scan 2026-10-12): without HMAC_SECRET the writers store a NULL
// phone hash, so a FORCE backfill's authoritative replace put NULL over the
// good hashes an already-mirrored date held. Both backfills (this suite loads
// inboundCalls.js too) now refuse each already-mirrored date when the secret
// is missing, and still write a date Neon has never seen (the PC-10 path).
test('PIPE-15: force backfills without HMAC_SECRET refuse already-mirrored dates, still write new ones', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const saved = { im: h.ctx.icFetchMirroredDates_, om: h.ctx.ocFetchMirroredDates_,
                  iw: h.ctx.writeInboundCallsToNeon, ow: h.ctx.writeOutboundCallsToNeon };
  const written = { in: [], out: [] };
  h.ctx.icFetchMirroredDates_ = function () { return { '2026-09-01': true }; };
  h.ctx.ocFetchMirroredDates_ = function () { return { '2026-09-01': true }; };
  h.ctx.writeInboundCallsToNeon = function (legs, o) { written.in.push(o.expectedDateIso); return { inserted: 1 }; };
  h.ctx.writeOutboundCallsToNeon = function (legs, o) { written.out.push(o.expectedDateIso); return { inserted: 1 }; };
  const sheets = () => makeFakeSpreadsheet({ sheets: {
    'Call_Legs_2026-09-01': [['CALL ID'], ['1']], 'Call_Legs_2026-09-02': [['CALL ID'], ['2']] } });
  try {
    delete h.state.props.HMAC_SECRET;
    for (const [fn, key] of [['backfillInboundCalls', 'in'], ['backfillOutboundCalls', 'out']]) {
      h.state.spreadsheet = sheets();
      const res = h.call(fn, null, null, true);
      assert.deepEqual(Array.from(written[key]), ['2026-09-02'], fn + ': only the never-mirrored date is written');
      assert.equal(res.failures, 1, fn + ': the refused date is a FAILURE (keeps a deferred-mirror date queued)');
    }
    // With the secret set, force rewrites everything as before.
    h.state.props.HMAC_SECRET = 's3cret';
    written.in = []; written.out = [];
    h.state.spreadsheet = sheets();
    assert.equal(h.call('backfillInboundCalls', null, null, true).failures, 0);
    h.state.spreadsheet = sheets();
    assert.equal(h.call('backfillOutboundCalls', null, null, true).failures, 0);
    assert.deepEqual(Array.from(written.in), ['2026-09-01', '2026-09-02']);
    assert.deepEqual(Array.from(written.out), ['2026-09-01', '2026-09-02']);
  } finally {
    delete h.state.props.HMAC_SECRET;
    h.ctx.icFetchMirroredDates_ = saved.im; h.ctx.ocFetchMirroredDates_ = saved.om;
    h.ctx.writeInboundCallsToNeon = saved.iw; h.ctx.writeOutboundCallsToNeon = saved.ow;
  }
});

// BRS-4 (broad-scan 2026-12-18): the PIPE-15 guard used a best-effort read, so
// "could not check" read as "nothing is mirrored" and the refusal vanished
// exactly when it could not be proven safe.
test('BRS-4: without HMAC_SECRET, a force backfill that cannot tell what is mirrored writes NOTHING', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const saved = { conn: h.ctx.getReachableNeonConn_, iw: h.ctx.writeInboundCallsToNeon, ow: h.ctx.writeOutboundCallsToNeon,
                  log: h.ctx.logPipelineHealthWithFallback_ };
  const written = [];
  h.ctx.writeInboundCallsToNeon = function (legs, o) { written.push('in ' + o.expectedDateIso); return { inserted: 1 }; };
  h.ctx.writeOutboundCallsToNeon = function (legs, o) { written.push('out ' + o.expectedDateIso); return { inserted: 1 }; };
  h.ctx.logPipelineHealthWithFallback_ = function () {};
  const sheets = () => makeFakeSpreadsheet({ sheets: {
    'Call_Legs_2026-09-01': [['CALL ID'], ['1']], 'Call_Legs_2026-09-02': [['CALL ID'], ['2']] } });
  const connThat = (onQuery) => function () {
    return { createStatement: function () { return { executeQuery: onQuery, close: function () {} }; }, close: function () {} };
  };
  const rsOf = (json) => { let i = 0; return { next: function () { return i++ === 0; }, getString: function () { return json; }, close: function () {} }; };
  try {
    delete h.state.props.HMAC_SECRET;
    for (const fn of ['backfillInboundCalls', 'backfillOutboundCalls']) {
      // Neon unreachable: the run stops as unreachable (a deferred-mirror date stays queued).
      h.ctx.getReachableNeonConn_ = function () { return null; };
      h.state.spreadsheet = sheets();
      let res = h.call(fn, null, null, true);
      assert.equal(res.unreachable, true, fn + ': unreachable is reported as unreachable');
      assert.match(res.stoppedEarly, /Neon unreachable/);

      // The read itself failed: every date is refused, by name.
      h.ctx.getReachableNeonConn_ = connThat(function () { throw new Error('canceling statement due to statement timeout'); });
      h.state.spreadsheet = sheets();
      res = h.call(fn, null, null, true);
      assert.equal(res.failures, 2, fn + ': both dates refused');
      assert.deepEqual(written, [], fn + ': nothing written while the check is unknown');

      // The table does not exist yet: nothing can be mirrored, so the dates are written (the PC-10 path).
      h.ctx.getReachableNeonConn_ = connThat(function () { throw new Error('ERROR: relation "x_calls" does not exist'); });
      h.state.spreadsheet = sheets();
      res = h.call(fn, null, null, true);
      assert.equal(written.length, 2, fn + ': a missing table is a known "no dates"');
      written.length = 0;

      // A good read still refuses only the mirrored date (PIPE-15 unchanged).
      h.ctx.getReachableNeonConn_ = connThat(function () { return rsOf('["2026-09-01"]'); });
      h.state.spreadsheet = sheets();
      res = h.call(fn, null, null, true);
      assert.equal(res.failures, 1);
      assert.equal(written.length, 1);
      assert.match(written[0], /2026-09-02/);
      written.length = 0;
    }
    // The non-strict read (the dry-run / skip list) keeps its best-effort contract.
    h.ctx.getReachableNeonConn_ = function () { return null; };
    assert.deepEqual(JSON.parse(JSON.stringify(h.call('icFetchMirroredDates_'))), {});
    assert.equal(h.call('icFetchMirroredDates_', true), false);
    h.ctx.getReachableNeonConn_ = connThat(function () { throw new Error('boom'); });
    assert.deepEqual(JSON.parse(JSON.stringify(h.call('ocFetchMirroredDates_'))), {});
    assert.equal(h.call('ocFetchMirroredDates_', true), null);
  } finally {
    delete h.state.props.HMAC_SECRET;
    h.ctx.getReachableNeonConn_ = saved.conn; h.ctx.writeInboundCallsToNeon = saved.iw; h.ctx.writeOutboundCallsToNeon = saved.ow;
    h.ctx.logPipelineHealthWithFallback_ = saved.log;
  }
});

// F8 (broad-scan 2026-10-14): PC-10 made a capture written WITHOUT phone
// hashes (no HMAC_SECRET) a failure on the inline daily path only. The
// backfills -- which the deferred mirror, the PIPE-7 catch-up and editor runs
// all drain through -- logged a plain success while callbacks and insurer
// labels went blind. They now count such dates, fail their summary row and
// return the count.
test('F8: a backfill whose writes were hashless FAILS its summary row and returns the count', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const saved = { im: h.ctx.icFetchMirroredDates_, om: h.ctx.ocFetchMirroredDates_,
                  iw: h.ctx.writeInboundCallsToNeon, ow: h.ctx.writeOutboundCallsToNeon,
                  log: h.ctx.logPipelineHealthWithFallback_ };
  const rows = [];
  let hashless = true;
  h.ctx.icFetchMirroredDates_ = function () { return {}; };
  h.ctx.ocFetchMirroredDates_ = function () { return {}; };
  h.ctx.writeInboundCallsToNeon = function () { return { inserted: 3, hashless: hashless }; };
  h.ctx.writeOutboundCallsToNeon = function () { return { inserted: 3, hashless: hashless }; };
  h.ctx.logPipelineHealthWithFallback_ = function (ss, ev) { rows.push(ev); };
  const sheets = () => makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-09-01': [['CALL ID'], ['1']] } });
  try {
    for (const [fn, step] of [['backfillInboundCalls', 'inboundBackfill'], ['backfillOutboundCalls', 'outboundBackfill']]) {
      rows.length = 0; hashless = true;
      h.state.spreadsheet = sheets();
      const res = h.call(fn, null, null, false);
      assert.equal(res.hashless, 1, fn + ': the hashless date is counted');
      assert.equal(res.failures, 0, fn + ': written, so not a write failure (a retry cannot add hashes)');
      const row = rows.filter(function (r) { return r.step === step; })[0];
      assert.equal(row.status, 'failure', fn + ': the summary row is a FAILURE');
      assert.match(row.notes, /WRITTEN WITHOUT phone hashes: 2026-09-01/);
      assert.match(row.notes, /HMAC_SECRET/);

      rows.length = 0; hashless = false;
      h.state.spreadsheet = sheets();
      const ok = h.call(fn, null, null, false);
      assert.equal(ok.hashless, 0);
      assert.equal(rows.filter(function (r) { return r.step === step; })[0].status, 'success', fn + ': a hashed run stays green');
    }
  } finally {
    h.ctx.icFetchMirroredDates_ = saved.im; h.ctx.ocFetchMirroredDates_ = saved.om;
    h.ctx.writeInboundCallsToNeon = saved.iw; h.ctx.writeOutboundCallsToNeon = saved.ow;
    h.ctx.logPipelineHealthWithFallback_ = saved.log;
  }
});

// ── OXT-1 (owner 2026-10-27): the outbound twin of IXT-1 ─────────────────
// The owner's IXT-1 legs reshaped as an OUTBOUND call: Daniel (352) dials the
// patient, tries Nash (242) while on the line -- missed, voicemail -- then
// reaches him on a forked call named in Transfer To Call ID; Nash takes over.
const OX_D = '10/26/2026 ';
const OX_NUM = '12542223333';
function oxCall(extra) {
  extra = extra || {};
  return [leg({ callId: 'OB1', legId: 1, start: OX_D + (extra.start || '9:30:00'), connected: OX_D + (extra.connected || '9:30:10'),
    stop: OX_D + (extra.stop || '9:41:37'), direction: 'Outgoing', talk: extra.talk || '0:11:27', caller: '352',
    callerName: 'Daniel (Dishant) Sahani', callee: OX_NUM, answered: 'Answered', to: extra.to || 'T1', dept: 'Customer Success' })];
}
function oxAttempt(id, start, calleeExt, calleeName) {
  const p = start.split(':').map(Number);
  const t = p[0] * 3600 + p[1] * 60 + p[2] + 16;
  const end = Math.floor(t / 3600) + ':' + String(Math.floor(t / 60) % 60).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
  return [
    leg({ callId: id, legId: 1, start: OX_D + start, stop: OX_D + end, direction: 'Internal', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: calleeExt, calleeName: calleeName, missed: 'Missed' }),
    leg({ callId: id, legId: 2, start: OX_D + end, connected: OX_D + end, stop: OX_D + end, direction: 'Internal', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: 'Voicemail (' + calleeExt + ')', calleeName: calleeName, missed: 'Missed' }),
  ];
}
function oxForked() {
  return [
    leg({ callId: 'T1', legId: 1, start: OX_D + '9:37:54', connected: OX_D + '9:37:54', stop: OX_D + '9:46:32', direction: 'Internal', talk: '0:08:37', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: '242', calleeName: 'Nash (Nitin) Parashar', answered: 'Answered' }),
    leg({ callId: 'T1', legId: 2, start: OX_D + '9:37:55', stop: OX_D + '9:41:38', direction: 'Internal', caller: '242', callerName: 'Nash (Nitin) Parashar', callee: 'CallRecording (595)' }),
    leg({ callId: 'T1', legId: 3, start: OX_D + '9:41:38', connected: OX_D + '9:41:38', stop: OX_D + '9:46:32', direction: 'Outgoing', talk: '0:04:54', caller: '242', callerName: 'Nash (Nitin) Parashar', callee: OX_NUM, answered: 'Answered' }),
  ];
}
const oxAdded = (r) => JSON.parse(JSON.stringify(r.journey.filter((e) => e.transfer)));

test('OXT-1: an outbound call gains the missed attempt, the consult and the hand-over -- journey only', function () {
  const alone = build(oxCall({ to: 'N/A' }))[0];
  const stats = {};
  const recs = h.call('buildOutboundCallRecords_', oxCall().concat(oxAttempt('A1', '9:34:55', '242', 'Nash (Nitin) Parashar')).concat(oxForked()), { ixtStats: stats });
  assert.equal(recs.length, 1, 'the continuation stays dropped (OBX-1); the attempt is no record');
  const r = recs[0];
  assert.deepEqual(oxAdded(r), [
    { t: '09:34:55', name: 'Nash (Nitin) Parashar', kind: 'leg', missed: true, transfer: true, secs: 16, voicemail: true },
    { t: '09:37:54', name: 'Nash (Nitin) Parashar', kind: 'answer', talk: 224, transfer: true, consult: true },
    { t: '09:41:38', name: 'Nash (Nitin) Parashar', kind: 'answer', talk: 294, transfer: true, handover: true, secs: 294 },
  ]);
  ['connected', 'talkSeconds', 'ringSeconds', 'attempts', 'callStart', 'agentName', 'department'].forEach((k) => {
    assert.deepEqual(r[k], alone[k], k + ' never moves');
  });
  assert.equal(stats.linked, 1);
  assert.equal(stats.timing, 1);
  assert.equal(stats.sinceConnect['2-10m'], 1, '4m45s after connect');
  assert.ok(!JSON.stringify(r.journey).includes('2542223333'), 'no number in the journey');
});

test('OXT-1: an attempt deep into a long call lands in the 30m+ bucket (the hold-wait risk the diagnostic sizes)', function () {
  const stats = {};
  const recs = h.call('buildOutboundCallRecords_', oxCall({ to: 'N/A', stop: '10:20:00', talk: '0:49:50' })
    .concat(oxAttempt('A1', '10:05:00', '242', 'Nash (Nitin) Parashar')), { ixtStats: stats });
  assert.equal(oxAdded(recs[0]).length, 1);
  assert.equal(stats.sinceConnect['30m+'], 1);
});

test('OXT-1: nothing is attached before the outside party connected or after the agent\'s leg ended', function () {
  const recs = build(oxCall({ to: 'N/A' })
    .concat(oxAttempt('A0', '9:29:00', '242', 'Nash (Nitin) Parashar'))
    .concat(oxAttempt('A9', '9:50:00', '242', 'Nash (Nitin) Parashar')));
  assert.equal(oxAdded(recs[0]).length, 0);
});

// The agent live on an inbound call AND an outbound call at once: an internal
// dial then belongs to neither for certain, so BOTH captures leave it out.
function oxInboundAt() {
  return [
    leg({ callId: 'IN1', legId: 1, start: OX_D + '9:31:00', stop: OX_D + '9:31:30', direction: 'Incoming', caller: '12145550001', callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId: 'IN1', legId: 2, start: OX_D + '9:31:30', connected: OX_D + '9:31:30', stop: OX_D + '9:40:00', direction: 'Incoming', talk: '0:08:30', caller: '12145550001', callee: '352', calleeName: 'Daniel (Dishant) Sahani', answered: 'Answered' }),
  ];
}
test('OXT-1: the agent on an inbound AND an outbound call at once -- the attempt goes to neither', function () {
  const rows = oxCall({ to: 'N/A' }).concat(oxInboundAt()).concat(oxAttempt('A1', '9:34:55', '242', 'Nash (Nitin) Parashar'));
  const so = {}, si = {};
  const ob = h.call('buildOutboundCallRecords_', rows, { ixtStats: so });
  const inb = h.call('buildInboundCallRecords_', rows, { ixtStats: si });
  assert.equal(oxAdded(ob[0]).length, 0, 'outbound');
  const inRec = inb.find((r) => r.callId === 'IN1');
  assert.equal(inRec.journey.filter((e) => e.transfer).length, 0, 'inbound (IXT-1 gains the same check)');
  assert.equal(so.twoCalls, 1);
  assert.equal(si.twoCalls, 1);
});

test('OXT-1: a transfer target named by an inbound call AND an outbound call is claimed by neither', function () {
  const inbound = oxInboundAt();
  inbound[1][15] = 'T1';
  const rows = oxCall().concat(inbound).concat(oxForked());
  const so = {};
  const ob = h.call('buildOutboundCallRecords_', rows, { ixtStats: so });
  const inb = h.call('buildInboundCallRecords_', rows);
  assert.equal(oxAdded(ob.find((r) => r.callId === 'OB1')).length, 0);
  assert.equal(inb.find((r) => r.callId === 'IN1').journey.filter((e) => e.transfer).length, 0);
  assert.equal(so.ambiguous, 1);
});

test('OXT-1: the OBX diagnostics\' keepTransferTargets build is left as it was', function () {
  const recs = h.call('buildOutboundCallRecords_', oxCall().concat(oxForked())
    .concat(oxAttempt('A1', '9:34:55', '242', 'Nash (Nitin) Parashar')), { keepTransferTargets: true });
  assert.equal(recs.length, 2, 'the continuation is kept for the diagnostics');
  recs.forEach((r) => assert.equal(oxAdded(r).length, 0, r.callId));
});

test('OXT-1: a transfer target named only by an INBOUND call is the inbound capture\'s -- the outbound build leaves it', function () {
  const inbound = oxInboundAt();
  inbound[1][15] = 'T1';
  const rows = oxCall({ to: 'N/A', start: '8:00:00', connected: '8:00:10', stop: '8:10:00', talk: '0:09:50' }).concat(inbound).concat(oxForked());
  const ob = build(rows);
  assert.equal(oxAdded(ob.find((r) => r.callId === 'OB1')).length, 0);
});

// NX-2 (owner 2026-10-30): the owner's 10/19 call 1783985220389 (number
// disguised) -- Alan's 1-second OUTBOUND call plus 8x8's CallRecording leg,
// which 8x8 marks Incoming "from" the dialled number. The inbound capture read
// it as a call FROM the customer, answered in a second (the old "N." step), and
// Gate 1 here dropped it. A recording leg is not a caller.
function nx2Rows(extra) {
  const D = '10/19/2026 ';
  const C = '17275550199';
  return [
    leg({ callId: '1783985220389', legId: 2, start: D + '14:35:02', stop: D + '14:35:02', direction: 'Incoming',
      caller: C, callerName: 'N/A', callee: 'CallRecording', calleeName: 'N/A', dialIn: C, dept: 'Inside Sales - Power Mobility' }),
    leg({ callId: '1783985220389', legId: 1, start: D + '14:34:57', connected: D + '14:35:01', stop: D + '14:35:02',
      direction: 'Outgoing', talk: '0:00:01', callTime: '0:00:05', caller: '107', callerName: 'Alan (Abhishek) Verma',
      callee: C, calleeName: 'N/A', answered: 'Answered', dept: 'Inside Sales - Power Mobility' }),
  ].concat(extra || []);
}

test('NX-2: an outbound call whose recording leg 8x8 marks Incoming is an OUTBOUND call, not an inbound one', function () {
  const ob = JSON.parse(JSON.stringify(build(nx2Rows())));
  assert.equal(ob.length, 1, 'Gate 1 no longer drops it');
  assert.equal(ob[0].callId, '1783985220389');
  assert.equal(ob[0].agentExt, '107');
  assert.equal(ob[0].connected, true);
  assert.equal(ob[0].talkSeconds, 1);
  assert.equal(h.call('buildInboundCallRecords_', nx2Rows()).length, 0, 'and the inbound capture no longer files it');
});

test('NX-2: a real inbound call keeps its record when it also carries an Incoming recording leg', function () {
  const D = '10/19/2026 ';
  const C = '17275550199';
  const rows = [
    leg({ callId: 'IN1', legId: 1, start: D + '10:00:00', stop: D + '10:00:20', direction: 'Incoming', caller: C, callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId: 'IN1', legId: 2, start: D + '10:00:20', connected: D + '10:00:20', stop: D + '10:03:20', direction: 'Incoming', talk: '0:03:00',
      caller: C, callee: '240', calleeName: 'Camila (Cheshta) Bhutani', answered: 'Answered', dept: 'Customer Success' }),
    leg({ callId: 'IN1', legId: 3, start: D + '10:00:21', stop: D + '10:03:20', direction: 'Incoming', caller: C, callee: 'CallRecording' }),
  ];
  const recs = JSON.parse(JSON.stringify(h.call('buildInboundCallRecords_', rows)));
  assert.equal(recs.length, 1);
  assert.equal(recs[0].disposition, 'answered');
  assert.equal(recs[0].callerNumber, '+17275550199');
  assert.equal(build(rows).length, 0, 'still not an outbound call');
  assert.equal(h.call('icIsCallerIncoming_', rows[2]), false);
  assert.equal(h.call('icIsCallerIncoming_', rows[1]), true);
});

test('NX-2: the inbound side\'s outbound-busy index sees the call too (an inbound call at the same moment is not its twin)', function () {
  const groups = h.call('icGroupLegsByRoot_', nx2Rows());
  const idx = JSON.parse(JSON.stringify(h.call('icBusyIndexes_', groups, {})));
  assert.equal(idx.outboundBusy.length, 1, 'the call with an Incoming recording leg is an outbound call to every index');
});

// NR-1: a refused Neon write used to reach Pipeline Health, the watchdog email
// and the backfill summary as a bare "FAILED: <date>" -- the reason lived only
// in the execution log (the 2026-12-17 storage-cap episode). The writers now
// return a safe one-line `errorMessage`, and every consumer shows it.
const NR1_ERR = 'ERROR: could not extend file because project size limit (512 MB) has been exceeded';
function nr1ThrowingConn(cap) {
  cap.rollbacks = 0;
  return {
    setAutoCommit: function () {},
    createStatement: function () {
      return { execute: function (sql) { if (/^INSERT|^DELETE/.test(sql)) throw new Error(NR1_ERR); return true; },
        executeQuery: function () { throw new Error(NR1_ERR); }, close: function () {} };
    },
    commit: function () {}, rollback: function () { cap.rollbacks++; }, close: function () {},
  };
}

test('NR-1: a refused write returns the database error as errorMessage (both writers)', function () {
  const saved = h.ctx.getReachableNeonConn_;
  try {
    delete h.state.props.HMAC_SECRET;
    const capOut = {};
    h.ctx.getReachableNeonConn_ = function () { return nr1ThrowingConn(capOut); };
    const out = h.call('writeOutboundCallsToNeon', OB_ROWS, { authoritative: true, expectedDateIso: '2026-07-22' });
    assert.equal(out.error, true);
    assert.match(out.errorMessage, /project size limit \(512 MB\) has been exceeded/);
    assert.equal(capOut.rollbacks, 1, 'the transaction rolled back, so the stored rows stand');

    const capIn = {};
    h.ctx.getReachableNeonConn_ = function () { return nr1ThrowingConn(capIn); };
    const inb = h.call('writeInboundCallsToNeon', F2_INBOUND_ONLY, { authoritative: true, expectedDateIso: '2026-07-22' });
    assert.equal(inb.error, true);
    assert.match(inb.errorMessage, /project size limit \(512 MB\) has been exceeded/);
  } finally {
    h.ctx.getReachableNeonConn_ = saved;
  }
});

test('NR-1: the reason is one line, capped, and never carries a phone-number-shaped run', function () {
  const r = h.call('icWriterErrorReason_', new Error('Failing row contains (1762242202191, 12145550123,\n  2145550199, +12145550188)'));
  assert.ok(!/\n/.test(r), 'one line');
  assert.match(r, /1762242202191/, 'a 13-digit call id survives');
  assert.ok(!/2145550123|2145550199|2145550188/.test(r), 'no 10/11-digit number survives: ' + r);
  assert.equal(h.call('icWriterErrorReason_', new Error('x'.repeat(500))).length, 200);
  assert.equal(h.call('icWriterErrorReason_', 'plain string'), 'plain string');
});

test('NR-1: a backfill FAILED entry names the writer\'s reason (both backfills)', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const saved = { im: h.ctx.icFetchMirroredDates_, om: h.ctx.ocFetchMirroredDates_,
                  iw: h.ctx.writeInboundCallsToNeon, ow: h.ctx.writeOutboundCallsToNeon,
                  log: h.ctx.logPipelineHealthWithFallback_ };
  const rows = [];
  h.ctx.icFetchMirroredDates_ = function () { return {}; };
  h.ctx.ocFetchMirroredDates_ = function () { return {}; };
  h.ctx.writeInboundCallsToNeon = function () { return { inserted: 0, skipped: 0, error: true, errorMessage: 'size limit exceeded' }; };
  h.ctx.writeOutboundCallsToNeon = function () { return { inserted: 0, skipped: 0, error: true, errorMessage: 'size limit exceeded' }; };
  h.ctx.logPipelineHealthWithFallback_ = function (ss, ev) { rows.push(ev); };
  try {
    h.state.props.HMAC_SECRET = 's3cret';
    for (const [fn, step] of [['backfillInboundCalls', 'inboundBackfill'], ['backfillOutboundCalls', 'outboundBackfill']]) {
      rows.length = 0;
      h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-09-01': [['CALL ID'], ['1']] } });
      const res = h.call(fn, null, null, false);
      assert.equal(res.failures, 1, fn);
      const row = rows.filter(function (r) { return r.step === step; })[0];
      assert.equal(row.status, 'failure', fn);
      assert.match(row.notes, /FAILED: 2026-09-01 \(size limit exceeded\)/, fn);
    }
  } finally {
    delete h.state.props.HMAC_SECRET;
    h.ctx.icFetchMirroredDates_ = saved.im; h.ctx.ocFetchMirroredDates_ = saved.om;
    h.ctx.writeInboundCallsToNeon = saved.iw; h.ctx.writeOutboundCallsToNeon = saved.ow;
    h.ctx.logPipelineHealthWithFallback_ = saved.log;
  }
});

test('NR-1: the daily import\'s :Inbound / :Outbound failure row and email carry the reason', function () {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../apps-script/cdr-import/autoImport.js'), 'utf8');
  for (const t of ['inbound', 'outbound']) {
    assert.ok(src.includes("' | writer reported error: '   // NR-1\n              + (" + t + "Res.errorMessage"), t + ' Pipeline Health note');
    assert.ok(src.includes('(' + t + "Res.errorMessage ? 'Error: ' + " + t + 'Res.errorMessage'), t + ' admin email');
  }
});
