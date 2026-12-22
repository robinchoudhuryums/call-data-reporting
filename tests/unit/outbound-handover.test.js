'use strict';
// CNH-3 (cycle 262 Batch 2, scan F4) -- a call an EMPLOYEE PLACES and then
// hands to a colleague. 8x8 writes the hand-over leg with the dialed party as
// an Incoming caller, so the whole call read as an inbound one: the outbound
// capture dropped it (Gate 1) and the Direct build filed the placer's dial as
// "own talk on an inbound call" with no inbound event of theirs to credit.
// The placer's call vanished from Outbound and from their Direct figures.
//
// ONE rule now names that shape (inboundCalls.js::icPlacedHandOverCutoff_ /
// icPlacedHandOverRoots_); the outbound capture and the Direct build both use
// it. Every fixture below runs through BOTH, so the two cannot drift apart.
// CNH-7 (owner ruling 2026-12-22, "keep it and mark it"): the inbound capture
// keeps the call -- the colleague did take it -- and MARKS it internal, naming
// the placer and linking it to its own outbound record, so no inbound figure
// counts a call no customer placed. The tests at the end pin the mark, that
// nothing else on the record moves, and how the dashboard words it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');

const h = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'inboundCalls.js', 'outboundCalls.js', 'directCallMetrics.js'] });
const J = function (v) { return JSON.parse(JSON.stringify(v)); };
const DAY = '03/09/2026 ';
const OUTSIDE = '+19039167672';
const MAPS = {
  extToAgent: { '101': { name: 'Anna', dept: 'CSR' }, '102': { name: 'Bob', dept: 'CSR' } },
  queueExtSet: new Set(['103']),
  exclusions: new Set(['103']),
};

function leg(o) {
  const r = new Array(40).fill('');
  r[0] = o.cid; r[1] = o.leg || 1; r[2] = DAY + o.start; r[3] = o.conn ? DAY + o.conn : ''; r[4] = o.stop ? DAY + o.stop : '';
  r[5] = o.dir; r[6] = o.talk || ''; r[7] = o.callTime || o.talk || '';
  r[8] = o.caller || ''; r[9] = o.callerName || ''; r[10] = o.callee || ''; r[11] = o.calleeName || '';
  r[14] = o.parent || ''; r[15] = o.to || ''; r[16] = o.dialIn || '';
  r[23] = o.missed ? 'Missed' : ''; r[25] = o.answered ? 'Answered' : ''; r[36] = o.depts || '';
  return r;
}
// The owner's call 1796368772296: Bob dials out, then hands the party to Anna.
function handOver(extra) {
  return [
    leg({ cid: 'H1', start: '10:00:00', stop: '10:02:05', dir: 'Outgoing', talk: '0:02:00', caller: '102', callerName: 'Bob',
      callee: OUTSIDE, answered: true, depts: 'CSR' }),
    leg({ cid: 'H1c', parent: 'H1', start: '10:02:10', stop: '10:05:15', dir: 'Incoming', talk: '0:03:00', caller: OUTSIDE,
      callee: '101', calleeName: 'Anna', answered: true, dialIn: '9039167672', depts: 'CSR' }),
  ].concat(extra || []);
}
const outbound = function (rows, opts) { return h.call('buildOutboundCallRecords_', rows, opts); };
const direct = function (rows) {
  const res = h.call('computeDirectCallMetrics', [new Array(40).fill('')].concat(rows), MAPS, { events: true });
  return { events: J(res.events), rows: J(res.rows) };
};
const rowOf = function (d, agent) { return d.rows.filter(function (r) { return r.agent === agent; })[0] || {}; };
const outEvents = function (d) { return d.events.filter(function (e) { return e.direction === 'out'; }).map(function (e) { return e.agent + ':' + e.callId; }); };

// ── the shape ────────────────────────────────────────────────────────────────

test('CNH-3: a placed call handed to a colleague is the placer\'s OUTBOUND call -- in the capture and in Direct', function () {
  const built = outbound(handOver());
  const recs = J(built);
  assert.equal(recs.length, 1, 'it used to be dropped whole');
  assert.equal(built._handOverKept, 1);
  const r = recs[0];
  assert.deepEqual([r.callId, r.agentName, r.agentExt, r.department, r.connected, r.talkSeconds, r.attempts],
    ['H1', 'Bob', '102', 'CSR', true, 120, 1], 'Bob\'s dial, his own talk, one attempt');
  assert.equal(r.calleeNumber, OUTSIDE, 'hashed at write, as on every outbound record');
  assert.ok(r.journey.length >= 2, 'the journey still shows the hand-over leg');

  const d = direct(handOver());
  assert.deepEqual(outEvents(d), ['Bob:H1']);
  const bob = rowOf(d, 'Bob'), anna = rowOf(d, 'Anna');
  assert.deepEqual([bob.ob_ext_total, bob.ob_ext_connected, bob.ob_ext_talk_sec], [1, 1, 120]);
  // The colleague's side is what it was: an outside call answered (DID-5 stores it via = colleague).
  assert.deepEqual([anna.ib_ext_answered, anna.ib_ext_talk_sec, anna.ob_ext_total], [1, 180, 0]);
  assert.deepEqual([bob.ib_ext_answered || 0, bob.ib_ext_missed_free || 0], [0, 0], 'the placer gains no inbound call');
});

test('CNH-3: only the legs before the hand-over are the placer\'s dial', function () {
  // After the hand-over the colleague's own talk leg is Outgoing to the same
  // number (the S2C-1 shape). It is Anna answering, never a second attempt.
  const after = leg({ cid: 'H1d', parent: 'H1', start: '10:02:12', stop: '10:05:15', dir: 'Outgoing', talk: '0:03:00', caller: '101',
    callerName: 'Anna', callee: OUTSIDE, answered: true, depts: 'CSR' });
  const r = J(outbound(handOver([after])))[0];
  assert.deepEqual([r.agentName, r.attempts, r.talkSeconds], ['Bob', 1, 120]);
  const d = direct(handOver([after]));
  assert.deepEqual(outEvents(d), ['Bob:H1'], 'Anna\'s talk leg is not an outbound call of hers');
  assert.equal(rowOf(d, 'Anna').ob_ext_total, 0);
  assert.equal(rowOf(d, 'Anna').ib_ext_answered, 1);
});

test('CNH-3: the rule itself -- when the hand-over began, per call', function () {
  const roots = J(h.call('icPlacedHandOverRoots_', handOver()));
  assert.deepEqual(Object.keys(roots), ['H1']);
  assert.equal(new Date(roots.H1).toISOString().slice(11, 19).length, 8, 'a timestamp: the first caller-Incoming leg\'s start');
  assert.equal(h.call('icPlacedHandOverCutoff_', handOver()), roots.H1);
  assert.equal(h.call('icPlacedHandOverCutoff_', []), null);
  assert.deepEqual(J(h.call('icPlacedHandOverRoots_', null)), {});
});

// ── what it must NOT match ───────────────────────────────────────────────────

function notPlaced(label, rows, inboundRoot) {
  test('CNH-3: ' + label + ' stays an inbound call', function () {
    assert.deepEqual(J(h.call('icPlacedHandOverRoots_', rows)), {});
    assert.equal(J(outbound(rows)).length, 0, 'no outbound record');
    assert.deepEqual(outEvents(direct(rows)), [], 'no outbound Direct event');
    if (inboundRoot) assert.ok(J(h.call('buildInboundCallRecords_', rows)).some(function (r) { return r.callId === inboundRoot; }));
  });
}

// An ordinary answered call: the caller arrives FIRST; the agent's own talk leg
// is Outgoing to the caller (measured at 3.8% of answered calls, S2C-1).
notPlaced('a caller who rang in, answered on the agent\'s Outgoing talk leg,', [
  leg({ cid: 'N1', start: '11:00:00', stop: '11:05:00', dir: 'Incoming', caller: '+12145550000', callee: '101', calleeName: 'Anna',
    callTime: '0:00:20', dialIn: '18005550100', depts: 'CSR' }),
  leg({ cid: 'N1b', parent: 'N1', start: '11:00:20', stop: '11:05:00', dir: 'Outgoing', talk: '0:04:00', caller: '101', callerName: 'Anna',
    callee: '+12145550000', answered: true, depts: 'CSR' }),
], 'N1');

notPlaced('a call whose Incoming leg is a DIFFERENT number from the one dialed', [
  leg({ cid: 'X1', start: '12:00:00', stop: '12:01:00', dir: 'Outgoing', talk: '0:00:50', caller: '102', callerName: 'Bob', callee: OUTSIDE, answered: true }),
  leg({ cid: 'X1c', parent: 'X1', start: '12:01:05', stop: '12:03:00', dir: 'Incoming', talk: '0:01:00', caller: '+12145550000', callee: '101',
    calleeName: 'Anna', answered: true }),
]);

notPlaced('a call with an anonymous Incoming leg', [
  leg({ cid: 'A1', start: '12:30:00', stop: '12:31:00', dir: 'Outgoing', talk: '0:00:50', caller: '102', callerName: 'Bob', callee: OUTSIDE, answered: true }),
  leg({ cid: 'A1c', parent: 'A1', start: '12:31:05', stop: '12:33:00', dir: 'Incoming', talk: '0:01:00', caller: 'Anonymous', callee: '101',
    calleeName: 'Anna', answered: true }),
]);

notPlaced('a call where the "dial" comes AFTER the caller arrived (same number)', [
  leg({ cid: 'L1', start: '13:00:00', stop: '13:04:00', dir: 'Incoming', talk: '0:01:00', caller: OUTSIDE, callee: '101', calleeName: 'Anna', answered: true }),
  leg({ cid: 'L1b', parent: 'L1', start: '13:01:10', stop: '13:04:00', dir: 'Outgoing', talk: '0:02:00', caller: '102', callerName: 'Bob', callee: OUTSIDE, answered: true }),
], 'L1');

test('CNH-3: a transfer\'s continuation is never a placed call -- the customer merged in after the colleagues\' consult', function () {
  // OBX-1's shape (the owner's 10/22 example, abridged): A is the customer's
  // inbound call, transferred to B. In B the consult legs come first, the
  // customer is merged in as an Outgoing leg, then sent on as Incoming legs.
  const rows = [
    leg({ cid: 'A', leg: 1, start: '8:43:54', stop: '8:52:06', dir: 'Incoming', talk: '0:08:12', caller: OUTSIDE, callee: '101',
      calleeName: 'Anna', to: 'B', answered: true }),
    leg({ cid: 'B', leg: 1, start: '8:47:01', stop: '8:56:20', dir: 'Internal', talk: '0:09:18', caller: '101', callerName: 'Anna',
      callee: '102', calleeName: 'Bob', answered: true }),
    leg({ cid: 'B', leg: 2, start: '8:52:07', stop: '8:58:25', dir: 'Outgoing', talk: '0:06:17', caller: '102', callerName: 'Bob',
      callee: OUTSIDE, answered: true }),
    leg({ cid: 'B', leg: 3, start: '8:56:27', stop: '8:58:25', dir: 'Incoming', talk: '0:01:57', caller: OUTSIDE, callee: '250',
      calleeName: 'Percy', answered: true }),
  ];
  assert.deepEqual(J(h.call('icPlacedHandOverRoots_', rows)), {});
  assert.equal(h.call('icPlacedHandOverCutoff_', rows.slice(1)), null, 'B does not BEGIN with the dial');
  assert.equal(J(outbound(rows)).length, 0);
  assert.equal(J(outbound(rows, { keepTransferTargets: true })).length, 0, 'not even for the diagnostics that keep continuations');
  assert.deepEqual(outEvents(direct(rows)).filter(function (e) { return /:B$/.test(e) && /^Bob/.test(e); }), [],
    'Bob\'s merge leg is not an outbound call of his');
  // And a group that DOES begin with a dial, but that another call transferred
  // into, is a continuation all the same (the roots-level test).
  const named = handOver([leg({ cid: 'Z', start: '9:50:00', stop: '9:59:00', dir: 'Incoming', talk: '0:05:00', caller: '+12145550000',
    callee: '101', calleeName: 'Anna', to: 'H1', answered: true })]);
  assert.deepEqual(J(h.call('icPlacedHandOverRoots_', named)), {});
  assert.deepEqual(outEvents(direct(named)), []);
  assert.equal(J(outbound(named)).length, 0, 'Gate 1b drops it as OBX-1\'s continuation');
});

test('CNH-3: 8x8\'s recording leg does not hide the dial, and an ordinary outbound call is untouched', function () {
  // A CallRecording leg that starts with (or before) the dial is not "the call's first leg".
  const rec = leg({ cid: 'H1r', parent: 'H1', start: '9:59:59', stop: '10:05:15', dir: 'Incoming', caller: OUTSIDE, callee: 'CallRecording 7' });
  assert.deepEqual(Object.keys(J(h.call('icPlacedHandOverRoots_', handOver([rec])))), ['H1']);
  assert.equal(J(outbound(handOver([rec]))).length, 1);
  const plain = [leg({ cid: 'P1', start: '14:00:00', stop: '14:02:00', dir: 'Outgoing', talk: '0:01:30', caller: '102', callerName: 'Bob',
    callee: OUTSIDE, answered: true })];
  const built = outbound(plain);
  assert.equal(J(built).length, 1);
  assert.equal(built._handOverKept, undefined);
  assert.deepEqual(outEvents(direct(plain)), ['Bob:P1']);
});

// ── CNH-7: the inbound record is kept and marked ─────────────────────────────

const inbound = function (rows) { return J(h.call('buildInboundCallRecords_', rows)); };

test('CNH-7: the inbound record is kept, marked internal, names the placer and links to its own outbound record', function () {
  const built = h.call('buildInboundCallRecords_', handOver());
  assert.equal(built._handOversMarked, 1);
  const r = J(built)[0];
  // What the ruling changes:
  assert.equal(r.isInternal, true, 'every inbound metric query excludes is_internal rows');
  assert.equal(r.handOver, true);
  assert.deepEqual([r.originAgent, r.originDept], ['Bob', 'CSR'], 'the PLACER, from the dial leg');
  assert.deepEqual([r.relatedCallId, r.relatedCallKind], ['H1', 'outbound'], 'its own id: the placer\'s outbound record of this call');
  assert.equal(J(outbound(handOver()))[0].callId, r.relatedCallId, 'and that record exists (CNH-3)');
  // What it does not: the external reading the record always had.
  assert.deepEqual([r.callId, r.disposition, r.firstAgent, r.dialIn], ['H1', 'answered', 'Anna', null]);
  assert.equal(r.callerNumber, OUTSIDE, 'still hashed at write -- Caller Lookup finds the call');
  assert.ok(r.journey.length >= 1);
});

test('CNH-7: nothing but the five mark fields differs from the unmarked record', function () {
  const marked = inbound(handOver())[0];
  // The same legs without the mark: a rule that names no hand-over.
  const saved = h.ctx.icPlacedHandOverRoots_;
  h.ctx.icPlacedHandOverRoots_ = function () { return {}; };
  let plain;
  try { plain = inbound(handOver())[0]; } finally { h.ctx.icPlacedHandOverRoots_ = saved; }
  assert.equal(plain.isInternal, false);
  const MARK = ['isInternal', 'handOver', 'originAgent', 'originDept', 'relatedCallId', 'relatedCallKind'];
  Object.keys(marked).concat(Object.keys(plain)).forEach(function (k) {
    if (MARK.indexOf(k) !== -1) return;
    assert.deepEqual(marked[k], plain[k], k + ' must not move');
  });
});

test('CNH-7: only that shape is marked -- an ordinary call, a transfer continuation and an internal request are not', function () {
  const ordinary = inbound([
    leg({ cid: 'N1', start: '11:00:00', stop: '11:05:00', dir: 'Incoming', talk: '0:04:00', caller: '+12145550000', callee: '101',
      calleeName: 'Anna', answered: true, dialIn: '18005550100', depts: 'CSR' }),
  ])[0];
  assert.deepEqual([ordinary.isInternal, !!ordinary.handOver, !!ordinary.relatedCallId, !!ordinary.originAgent], [false, false, false, false]);
  // A call another call transferred into is OBX-1's continuation, not a placed call.
  const named = inbound(handOver([leg({ cid: 'Z', start: '9:50:00', stop: '9:59:00', dir: 'Incoming', talk: '0:05:00', caller: '+12145550000',
    callee: '101', calleeName: 'Anna', to: 'H1', answered: true })]));
  named.forEach(function (r) { assert.ok(!r.handOver, r.callId + ' is not a hand-over'); });
  // An employee dialing a queue (internal origin) keeps its own reading.
  const internal = inbound([
    leg({ cid: 'I1', start: '13:00:00', stop: '13:01:00', dir: 'Internal', caller: '102', callerName: 'Bob', callee: '103',
      calleeName: 'A_Q_CSR', depts: 'CSR' }),
  ]);
  internal.forEach(function (r) { assert.ok(r.isInternal && !r.handOver && r.relatedCallId !== r.callId); });
});

test('CNH-7: a placer 8x8 does not name leaves the origin blank, never a number', function () {
  const rows = handOver();
  rows[0][9] = '';                       // the dial leg's caller name
  const r = inbound(rows)[0];
  assert.deepEqual([r.isInternal, r.handOver, r.originAgent], [true, true, null]);
  rows[0][9] = '+1 (903) 555-0100';      // a phone-shaped "name"
  assert.equal(inbound(rows)[0].originAgent, null);
});

test('CNH-7: the mark is applied LAST, and the assist diagnostics do not take a hand-over for a request', function () {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'inboundCalls.js'), 'utf8');
  const body = src.slice(src.indexOf('function buildInboundCallRecords_('), src.indexOf('function icMarkPlacedHandOvers_('));
  assert.match(body, /icPersonTransferEnrich_\([\s\S]{0,200}\);\s*\n\s*\/\/ CNH-7[^\n]*\n\s*icMarkPlacedHandOvers_\(records, groups, rawRows\);\s*\n\s*return records;\s*\n\}/,
    'after every pass, so each of them saw the record as the external call it is');
  assert.match(src, /var internal = records\.filter\(function \(r\) \{ return r\.isInternal && !r\.handOver; \}\);/);
  assert.match(src, /if \(!r\.isInternal \|\| r\.handOver\) \{/);
});

// ── CNH-7: how the dashboard reads the mark ──────────────────────────────────

const dash = loadGas({ files: ['Config.gs', 'Util.gs', 'CallerLookup.gs', 'AgentDay.gs', 'SystemHealth.gs'] });
const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');

test('CNH-7: the mark is the self-link -- an internal request, an outbound-linked assist and an ordinary call are not hand-overs', function () {
  const is = function (r) { return dash.call('isPlacedHandOverRow_', r); };
  assert.equal(is({ call_id: 'H1', is_internal: true, related_call_id: 'H1', related_call_kind: 'outbound' }), true);
  assert.equal(is({ call_id: 'H1', is_internal: true, related_call_id: 'H1', related_call_kind: 'OUTBOUND ' }), true, 'the sheet copy may carry case / spaces');
  assert.equal(is({ call_id: 'A1', is_internal: true, related_call_id: 'O9', related_call_kind: 'outbound' }), false, 'an assist placed during ANOTHER outbound call');
  assert.equal(is({ call_id: 'A1', is_internal: true, related_call_id: 'A1', related_call_kind: 'inbound' }), false);
  assert.equal(is({ call_id: 'A1', is_internal: true, related_call_id: 'A1', related_call_kind: null }), false, 'a missing kind reads inbound');
  assert.equal(is({ call_id: 'A1', is_internal: true, related_call_id: null }), false);
  assert.equal(is({ call_id: 'C1', is_internal: false, related_call_id: 'C1', related_call_kind: 'outbound' }), false);
  assert.equal(is({ call_id: '', is_internal: true, related_call_id: '', related_call_kind: 'outbound' }), false);
  assert.equal(is(null), false);
});

test('CNH-7: the call path and the agent-day row carry the mark, and say who placed the call', function () {
  const row = { call_date: '2026-12-10', call_id: 'H1', is_internal: true, related_call_id: 'H1', related_call_kind: 'outbound',
    origin_agent: 'Bob', origin_dept: 'CSR', first_agent: 'Anna', disposition: 'answered' };
  const shaped = J(dash.call('callerLookupShapeCall_', row));
  assert.deepEqual([shaped.handOver, shaped.isInternal, shaped.originAgent, shaped.relatedCallId, shaped.relatedCallKind],
    [true, true, 'Bob', 'H1', 'outbound']);
  assert.equal(J(dash.call('callerLookupShapeCall_', Object.assign({}, row, { related_call_id: 'O9' }))).handOver, false);
  const day = J(dash.call('agentDayShapeInbound_', row, null));
  assert.equal(day.handOver, true);
  const from = J(dash.call('agentDayInboundFrom_', row, { roster: { Bob: ['CSR'] }, depts: { CSR: true } }));
  assert.deepEqual(from, { kind: 'staff', name: 'Bob', dept: 'CSR', handOver: true });
  const req = J(dash.call('agentDayInboundFrom_', Object.assign({}, row, { related_call_id: null }), { roster: { Bob: ['CSR'] }, depts: { CSR: true } }));
  assert.deepEqual(req, { kind: 'staff', name: 'Bob', dept: 'CSR' }, 'an internal request reads as before');
  // The agent-day read asks for the two link columns, through to_jsonb (INV-63).
  const ad = fs.readFileSync(path.join(DASH, 'AgentDay.gs'), 'utf8');
  assert.match(ad, /to_jsonb\(inbound_calls\)->>'related_call_id' AS related_call_id, "\s*\n\s*\+\s*"to_jsonb\(inbound_calls\)->>'related_call_kind' AS related_call_kind "/);
});

test('CNH-7: the client says "handed over", never "internal request", and links the outbound record', function () {
  const dept = fs.readFileSync(path.join(DASH, 'script-5-dept.html'), 'utf8');
  assert.match(dept, /if \(c\.handOver\) \{[\s\S]{0,200}Placed by <strong>'[\s\S]{0,260}not a call the customer placed, so it is left out of the inbound figures/);
  assert.match(dept, /if \(c\.handOver && c\.relatedCallId && c\.callDate\) \{[\s\S]{0,420}data-cj-kind="outbound">view the outbound call’s path/);
  assert.ok(dept.indexOf('if (c.handOver) {') < dept.indexOf("} else if (c.isInternal && c.originAgent) {"), 'the hand-over wording wins over "Internal request from"');
  assert.match(dept, /c\.handOver \? '<span class="cj-internal-tag">handed over<\/span> · '/);
  const esc = fs.readFileSync(path.join(DASH, 'script-10-escalations.html'), 'utf8');
  assert.match(esc, /if \(c\.handOver\)\s+facts\.push\('handed over by a colleague'\);[^\n]*\n\s*else if \(c\.isInternal\)\s+facts\.push\('internal'\);/);
  assert.match(esc, /return p\.handOver \? 'Outside party, via ' \+ label : label;/);
  assert.match(esc, /c\.handOver \? ' <span class="ap-path">· handed over<\/span>'/);
});

test('CNH-3: without the shared rule in the project the Direct build behaves as before (no half-applied rule)', function () {
  const alone = loadGas({ project: 'cdr-import', files: ['directCallMetrics.js'] });
  const res = alone.call('computeDirectCallMetrics', [new Array(40).fill('')].concat(handOver()), MAPS, { events: true });
  assert.deepEqual(J(res.events).filter(function (e) { return e.direction === 'out'; }), []);
});

test('CNH-3 / CNH-7: not retroactive, so the build ledger carries each as a rule (v2 outbound side, v3 inbound side)', function () {
  const rules = J(dash.ctx.IMPORT_RULE_CHANGES_);
  const r2 = rules.filter(function (c) { return c.id === 'CNH-3'; })[0];
  const r3 = rules.filter(function (c) { return c.id === 'CNH-7'; })[0];
  assert.ok(r2 && r3, 'the dashboard\'s rule register names both');
  assert.deepEqual([r2.version, r2.outputs], [2, ['Outbound', 'Direct', 'DirectCalls']]);
  assert.deepEqual([r3.version, r3.outputs], [3, ['Inbound']]);
  const hb = loadGas({ project: 'cdr-import', files: ['buildDQEHistoricalData.js'] });
  assert.ok(hb.ctx.BUILD_LEDGER_RULES_VERSION_ >= 3);
});
