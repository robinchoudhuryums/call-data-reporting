'use strict';

// RingCentral cutover, batch R2a: the call-log converter (ringCentralCalls.js).
//
// The fixtures copy the SHAPES (leg kinds, results, offsets in seconds) read
// from two real days through the API; every name, number and id is invented.
// The converted rows then go through the REAL DQE, QCD, inbound, outbound and
// direct engines, against hand-counted answers: a row layout that "looks
// right" but that an engine reads differently fails here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'buildDQEHistoricalData.js', 'inboundCalls.js',
  'outboundCalls.js', 'directCallMetrics.js', 'transferFilter.js', 'NeonMirror.js', 'autoImport.js', 'importBulkCSVsFromDrive.js',
  'historyProbes.js', 'ringCentralAdapter.js', 'ringCentralExport.js', 'ringCentralApi.js', 'ringCentralCalls.js'] });
h.ctx.console = { log: function () {}, warn: function () {}, error: function () {} };
h.ctx.notifyNeonWriteFailure = function () {};
h.ctx.writeRowsToNeon = function () {};
h.ctx.writeDQERowsToNeon = function () {};
const plain = (v) => JSON.parse(JSON.stringify(v));
const C = plain(h.ctx.RC_OUT_COL);

const EXTS = [
  { id: 1, type: 'Department', name: 'A_Q_CSR', extensionNumber: '900' },
  { id: 2, type: 'Department', name: 'Backup CSR', extensionNumber: '901' },
  { id: 3, type: 'Department', name: 'IVR Introduction', extensionNumber: '902' },
  { id: 4, type: 'Department', name: 'UDC_A_Q_Main', extensionNumber: '903' },
  { id: 10, type: 'User', name: 'Ann Agent', extensionNumber: '555' },
  { id: 11, type: 'User', name: 'Bea Bell', extensionNumber: '556' },
  { id: 12, type: 'User', name: 'Cal Cole', extensionNumber: '557' },
  { id: 20, type: 'IvrMenu', name: 'Main Menu', extensionNumber: '700' },
  { id: 21, type: 'IvrMenu', name: 'Second Menu', extensionNumber: '701' },
  { id: 22, type: 'IvrMenu', name: 'Third Menu', extensionNumber: '702' },
  { id: 30, type: 'Site', name: 'Main Site' },
  { id: 40, type: 'ParkLocation', name: 'Park 1' },
];
const byId = {}; EXTS.forEach((x) => { byId[x.id] = x; });
const CALLER = { phoneNumber: '+17705550101', name: 'Pat Caller' };
const LINE = { phoneNumber: '+18885550100' };
const T0 = Date.parse('2026-12-22T17:00:00.000Z');          // 9:00 Pacific, 11:00 Central

let seq = 0;
const iso = (sec) => new Date(T0 + sec * 1000).toISOString();
// One record; leg offsets are seconds from the call's own start, like the report prints them.
function call(at, sec, result, legs, over) {
  const id = 's-a786e4z' + (++seq);
  const c = Object.assign({ id: 'rec' + seq, telephonySessionId: id, startTime: iso(at), duration: sec, direction: 'Inbound',
    action: 'Phone Call', result: result, from: CALLER, to: LINE }, over);
  c.legs = [{ master: true, legType: 'Accept', direction: 'Inbound', action: 'Phone Call', result: result, startTime: iso(at), duration: sec, from: CALLER, to: LINE }]
    .concat(legs.map((l) => Object.assign({ direction: 'Inbound', action: 'Phone Call', from: CALLER }, l, { startTime: iso(at + l.at) })));
  return c;
}
const step = (ext, at, sec, result) => ({ legType: 'Accept', result: result || 'Accepted', at, duration: sec, to: { extensionId: String(ext) }, extension: { id: ext } });
const ring = (user, at, sec, result, type) => ({ legType: type || 'PstnToSip', action: type || 'VoIP Call', direction: 'Outbound', result, at, duration: sec,
  from: { extensionId: String(user) }, to: { extensionId: '99999' }, extension: { id: user } });
const off = (user, at) => ring(user, at, 0, 'IP Phone Offline');
const out = (at, sec, result, over) => {
  const c = { id: 'rec' + (++seq), telephonySessionId: 's-out' + seq, startTime: iso(at), duration: sec, direction: 'Outbound', action: 'VoIP Call', result,
    from: { extensionId: '10', name: 'Ann Agent' }, to: { phoneNumber: '+17705550199' } };
  Object.assign(c, over);
  c.legs = [Object.assign({ master: true, legType: 'SipToPstnUnmetered', extension: { id: 10 } }, c)];
  return c;
};

const OPTS = {
  isQueue: (n) => h.call('icIsQueueName_', n),
  wallMs: h.call('rcPacificWall_'),
  extOf: (n) => ({ 'Ann Agent': '101', 'Bea Bell': '102' })[n] || '',
};
// What the Call Records export knows: Cal rang 6 s, everyone else 8 s, and Ann held 5 s.
const TIMES = Object.assign({}, OPTS, { timesOf: (c, r) => {
  if (!r) return { ringSec: 5, talkSec: c.sec - 5, holdSec: 0 };
  const rs = r.name === 'Cal Cole' ? 6 : 8;
  return { ringSec: rs, talkSec: r.sec - rs, holdSec: r.name === 'Ann Agent' ? 5 : 0 };
} });
const convert = (recs, opts) => h.call('rcConvertDay_', recs, byId, opts || TIMES);
const short = (rows) => rows.map((r) => [r[C.LEG_ID], r[C.CALLEE_NAME], r[C.CALL_TIME], r[C.TALK],
  [r[C.MISSED], r[C.ABANDONED], r[C.ANSWERED]].filter((x) => x !== '-').join('+'), r[C.CAUSE], r[C.PARENT_CALL_ID] === 'N/A' ? '' : 'ring'].join('|'));

// ---- the measured shapes -----------------------------------------------------

const simple = (at) => call(at, 60, 'Accepted', [step(30, 0, 0), step(20, 0, 18), step(1, 18, 42), off(10, 26), off(10, 26), ring(10, 26, 34, 'Call connected', 'FindMe')]);
// No answer, then a decline, then an answer -- each person with an extra offline device.
const threeRings = (at) => call(at, 86, 'Accepted', [step(30, 0, 0), step(3, 0, 14, 'Missed'), step(20, 14, 8), step(21, 23, 9), step(1, 32, 54),
  ring(10, 39, 20, 'No Answer'), off(10, 39), ring(11, 64, 3, 'Stopped'), off(11, 64), ring(12, 72, 14, 'Call connected'), off(12, 72)]);
const hungUpRinging = (at) => call(at, 120, 'Missed', [step(3, 0, 17, 'Missed'), step(20, 17, 23), step(1, 40, 80, 'Missed'), ring(10, 47, 73, 'Stopped'), off(10, 47)]);
const hungUpNoRing = (at) => call(at, 90, 'Missed', [step(20, 0, 20), step(1, 20, 70, 'Missed')]);
const endedInMenu = (at) => call(at, 40, 'Accepted', [step(3, 0, 0), step(20, 0, 40)]);
const direct = (at) => call(at, 57, 'Accepted', [step(11, 0, 57), off(11, 4), off(11, 4), ring(11, 4, 53, 'Call connected', 'FindMe')]);
const directMissed = (at) => call(at, 25, 'Missed', [step(11, 0, 25, 'Missed'), ring(11, 4, 21, 'No Answer')]);
const noStep = (at) => call(at, 5, 'Missed', []);
const overflow = (at) => call(at, 100, 'Accepted', [step(20, 0, 10), step(1, 10, 30, 'Missed'), ring(10, 17, 20, 'No Answer'), step(2, 40, 60), ring(12, 47, 53, 'Call connected')]);

test('an answered queue call becomes the 8x8 tree: menu, queue wait, person, and one ring row', function () {
  const d = convert([simple(0)]);
  assert.deepEqual(plain(short(d.rows)), [
    '1|Main Menu|0:00:18|0:00:00||||'.slice(0, -1),
    '3|A_Q_CSR|0:00:16|0:00:00||Transfer|',        // +18 to the pick-up at +34, not the whole 42 s
    '1|Ann Agent|0:00:08|0:00:00|Answered||ring',
    '4|Ann Agent|0:00:26|0:00:26|Answered||',
  ]);
  const q = d.rows[1], r = d.rows[2], a = d.rows[3];
  assert.equal(q[C.START], '12/22/2026 09:00:18', 'Pacific wall time');
  assert.deepEqual([q[C.CALLER], q[C.DIAL_IN], q[C.DIRECTION]], ['17705550101', '18885550100', 'Incoming']);
  assert.deepEqual([r[C.CALLER], r[C.CALLER_ID], r[C.CALLEE], r[C.DIRECTION], r[C.DIAL_IN]], ['CallQueue (900)', 'A_Q_CSR,900', '101', 'Internal', 'N/A'],
    'the ring row carries the queue, and the ROSTER extension rather than RingCentral\'s');
  assert.equal(r[C.PARENT_CALL_ID], q[C.CALL_ID]);
  assert.notEqual(r[C.CALL_ID], q[C.CALL_ID]);
  assert.deepEqual([a[C.START], a[C.CALLEE_HOLD_DURATION]], ['12/22/2026 09:00:34', '0:00:05']);
  assert.equal(d.noTimes, 0);
});

test('one missed ring per PERSON per moment: devices merge, an offline device never rang, a later re-ring is a second ring', function () {
  const d = convert([threeRings(0)]);
  assert.deepEqual(plain(short(d.rows)).filter((s) => /ring$/.test(s)),
    ['1|Ann Agent|0:00:20|0:00:00|Missed||ring', '1|Bea Bell|0:00:03|0:00:00|Missed||ring', '1|Cal Cole|0:00:06|0:00:00|Answered||ring']);
  assert.deepEqual(plain(d.queues), { A_Q_CSR: { offered: 1, answered: 1, hungUp: 0, hungUpOver60: 0, passedOn: 0 } });
  const devices = call(0, 90, 'Missed', [step(1, 0, 90, 'Missed'), ring(10, 7, 20, 'No Answer'), ring(10, 8, 20, 'No Answer', 'FindMe'), off(10, 7), ring(10, 40, 20, 'No Answer')]);
  assert.deepEqual(plain(convert([devices]).people), { 'Ann Agent': { rung: 2, answered: 0, missed: 2 } });
  const onlyOffline = call(0, 90, 'Missed', [step(1, 0, 90, 'Missed'), ring(10, 7, 80, 'Stopped'), off(11, 7), off(11, 7)]);
  assert.deepEqual(plain(convert([onlyOffline]).people), { 'Ann Agent': { rung: 1, answered: 0, missed: 1 } }, 'nobody misses a call on an unplugged phone');
  // Desk phone stops because the SAME person picked up on the app: one answered ring, no missed one.
  const both = call(0, 60, 'Accepted', [step(1, 0, 60), ring(10, 7, 9, 'Stopped'), ring(10, 7, 53, 'Call connected', 'FindMe')]);
  assert.deepEqual(plain(convert([both]).people), { 'Ann Agent': { rung: 1, answered: 1, missed: 0 } });
});

test('legs are numbered by role: the first queue is leg 3 with no menu, with one, and with four', function () {
  const legOf = (c, name) => convert([c]).rows.filter((r) => r[C.CALLEE_NAME] === name && r[C.PARENT_CALL_ID] === 'N/A').map((r) => r[C.LEG_ID]).join();
  assert.equal(legOf(call(0, 30, 'Missed', [step(1, 0, 30, 'Missed')]), 'A_Q_CSR'), '3');
  assert.equal(legOf(hungUpNoRing(0), 'A_Q_CSR'), '3');
  const four = call(0, 100, 'Missed', [step(3, 0, 10, 'Missed'), step(20, 10, 10), step(21, 20, 10), step(22, 30, 10), step(1, 40, 60, 'Missed')]);
  assert.equal(legOf(four, 'A_Q_CSR'), '3');
  assert.deepEqual(plain(short(convert([four]).rows)).slice(0, 2), ['1|IVR Introduction|0:00:10|0:00:00|||', '2|Main Menu|0:00:30|0:00:00|||'],
    'the later menus share leg 2 and lose no time');
  assert.equal(legOf(overflow(0), 'Backup CSR'), '4');
  assert.equal(legOf(overflow(0), 'Cal Cole'), '5', 'the backup pick-up is leg 5, which the CSR block counts for csr_exceptions');
  // A direct call is never leg 4: the CSR block reads leg 4 as a queue pick-up.
  assert.equal(legOf(direct(0), 'Bea Bell'), '1');
});

test('"Accepted" is not "answered": a call that ends in a menu, or on nothing, has nobody on it', function () {
  assert.deepEqual(plain(short(convert([endedInMenu(0)]).rows)), ['1|IVR Introduction|0:00:00|0:00:00|||', '2|Main Menu|0:00:40|0:00:00|Missed+Abandoned||']);
  assert.deepEqual(plain(short(convert([noStep(0)]).rows)), ['1|Main line|0:00:05|0:00:00|Missed+Abandoned||']);
  const lie = call(0, 40, 'Accepted', [step(1, 0, 40, 'Accepted'), off(10, 7)]);
  assert.deepEqual(plain(convert([lie]).refused), { 'accepted by a queue or person, but no phone answered': 1 });
});

test('without the export\'s seconds the call still converts, and says its talk time holds the ringing', function () {
  const d = convert([simple(0), out(5, 30, 'Call connected'), out(6, 9, 'Hang Up'), hungUpRinging(10)], OPTS);
  assert.equal(d.noTimes, 2, 'one answered queue call and one answered dial; unanswered calls need no split');
  assert.equal(d.rows[3][C.TALK], '0:00:34');
  assert.match(h.call('rcDayText_', d), /talk time still includes the ringing: 2\./);
});

test('every record is in exactly one count, and an unproven shape is refused by name', function () {
  const SALLY = { extensionId: '10' };
  const refusals = [
    ['a transfer', Object.assign(simple(0), { transferTarget: { telephonySessionId: 'x' } })],
    ['a transfer', (() => { const c = simple(0); c.legs[5].transferee = {}; return c; })()],
    ['one colleague calling another', call(0, 20, 'Accepted', [step(11, 0, 20)], { from: SALLY, to: { extensionId: '11' } })],
    ['one colleague calling another', out(0, 20, 'Call connected', { to: { extensionId: '11' } })],
    ['one call holding both its outgoing and its incoming side', call(0, 47, 'Missed', [Object.assign(ring(10, 0, 47, 'Call connected'), { legType: 'SipToPstnMetered' }), step(20, 0, 47)])],
    ['went to voicemail', call(0, 37, 'Voicemail', [step(20, 0, 14), step(11, 14, 23, 'Voicemail')])],
    ['more than one person answered', call(0, 60, 'Accepted', [step(1, 0, 60), ring(10, 7, 20, 'Call connected'), ring(11, 30, 30, 'Call connected')])],
    ['the call moved on after a person answered', call(0, 60, 'Missed', [step(1, 0, 30), ring(10, 7, 20, 'Call connected'), step(2, 30, 30, 'Missed')])],
    ['a queue this project does not recognize rang people: IVR Introduction', call(0, 60, 'Accepted', [step(3, 0, 60), ring(10, 7, 50, 'Call connected')])],
    ['a phone rang outside any queue or person', call(0, 60, 'Accepted', [step(20, 0, 60), ring(10, 7, 50, 'Call connected')])],
    ['a person\'s call rang someone else\'s phone', call(0, 60, 'Accepted', [step(11, 0, 60), ring(10, 7, 50, 'Call connected')])],
    ['a step on an extension RingCentral\'s list does not have', call(0, 60, 'Missed', [step(77, 0, 60, 'Missed')])],
    ['a step through a ParkLocation', call(0, 60, 'Missed', [step(40, 0, 60, 'Missed')])],
    ['a leg type not seen before: Hunting', call(0, 60, 'Missed', [step(1, 0, 60, 'Missed'), Object.assign(ring(10, 7, 9, 'Stopped'), { legType: 'Hunting' })])],
    ['a ring result not seen before: Busy', call(0, 60, 'Missed', [step(1, 0, 60, 'Missed'), ring(10, 7, 9, 'Busy')])],
    ['an action not seen before: Monitoring', call(0, 60, 'Missed', [Object.assign(step(1, 0, 60, 'Missed'), { action: 'Monitoring' })])],
    ['an outgoing result not seen before: Partial', out(0, 20, 'Partial')],
  ];
  refusals.forEach(([why, c]) => assert.deepEqual(plain(convert([c]).refused), { [why]: 1 }, why));

  const twin = simple(0), again = simple(0); again.telephonySessionId = twin.telephonySessionId;
  const once = direct(0);
  const day = [once, once,                                                       // read twice across a page boundary
    twin, again,                                                                 // two records of one session
    call(0, 47, 'Fax Receipt Error', []), call(0, 47, 'Fax Receipt Error', [step(3, 0, 0), step(20, 0, 46, 'Fax Receipt Error')]),
    call(0, 3, 'Rejected', []), call(0, 30, 'Missed', [step(4, 0, 30, 'Missed')]), refusals[0][1]];
  const d = convert(day);
  assert.deepEqual([d.read, d.converted, d.repeats, d.fax, d.rejected, d.sister], [9, 1, 1, 2, 1, 1]);
  assert.deepEqual(plain(d.refused), { 'several records for one call': 2, 'a transfer': 1 });
  assert.equal(d.converted + d.repeats + d.fax + d.rejected + d.sister + 3, d.read);
  assert.equal(new Set(d.rows.map((r) => r[C.CALL_ID])).size, 1, 'nothing left out leaks a row');
});

// ---- the converted day through the REAL engines ------------------------------

// Nine inbound + three outgoing calls, ten minutes apart from 9:00 Pacific.
const DAY = [simple(0), threeRings(600), hungUpRinging(1200), hungUpNoRing(1800), endedInMenu(2400), direct(3000), directMissed(3600), noStep(4200), overflow(4800),
  out(5400, 30, 'Call connected'), out(6000, 70, 'Hang Up'), out(6600, 3, 'Rejected')];
const CONV = convert(DAY);
const GRID = [CONV.header].concat(CONV.rows);
const ROSTER = [['Name', 'Ext', '', '', '', 'CSR'], ['CSR Queues', '900,901', '', '', '', 'Ann Agent, 101'], ['', '', '', '', '', 'Bea Bell, 102'], ['', '', '', '', '', 'Cal Cole, 103']];

test('the converted day passes the import\'s own source checks', function () {
  assert.deepEqual(plain(CONV.refused), {});
  assert.equal(h.call('sourceLayoutProblem_', GRID), '');
  h.call('assertSourceDateMatchesTab_', GRID, new Date(2026, 11, 22), 'Call_Legs_2026-12-22');
  GRID.forEach((r) => assert.equal(r.length, 44));
});

test('DQE: rung / missed / answered / talk per person, and a queue hang-up nobody was rung for', function () {
  const ss = makeFakeSpreadsheet({ sheets: { 'Raw Data': GRID, 'DQE Historical Data': [new Array(37).fill('')], 'DO NOT EDIT!': ROSTER } });
  h.fn('buildDQEHistoricalData')(ss._sheet('Raw Data'), ss._sheet('DQE Historical Data'));
  const rows = ss._sheet('DQE Historical Data')._data.slice(1).filter((r) => r[2]);
  const of = (n) => { const r = rows.filter((x) => x[2] === n)[0]; return r && [r[5], r[6], r[7], r[8]]; };   // rung, missed, answered, TTT
  assert.deepEqual(of('Ann Agent'), [4, 3, 1, '0:00:26']);        // simple; threeRings, hungUpRinging, overflow missed
  assert.deepEqual(of('Bea Bell'), [1, 1, 0, '0:00:00']);         // her two DIRECT calls are not queue rings
  assert.deepEqual(of('Cal Cole'), [2, 0, 2, '0:00:55']);         // 8 s + 47 s
  assert.equal(rows.filter((r) => r[2] === 'A_Q_CSR').length, 1, 'the no-ring hang-up is a queue row (INV-23)');
  const ann = rows.filter((r) => r[2] === 'Ann Agent')[0];
  assert.equal(ann[29], CONV.rows.filter((r) => r[C.ABANDONED] === 'Abandoned' && r[C.CALL_TIME] === '0:01:20')[0][C.CALL_ID],
    'the abandoned call\'s text id reaches col AD whole');
});

test('QCD: the queue\'s calls, hang-ups over a minute, and longest wait', function () {
  const labels = []; for (let r = 2; r <= 49; r++) labels.push([r === 13 ? 'A_Q_CSR' : '', '']);
  const target = {
    getSheetByName: (n) => (n === 'QCDR Output' ? { getRange: () => ({ getValues: () => labels }) } : null),
    getRangeByName: (n) => ({ getValues: () => (n === 'csr_team' ? [['Ann Agent, 101'], ['Bea Bell, 102']] : [['Cal Cole, 103']]) }),
  };
  const o = h.fn('calcQcdReport')(GRID, target).output;
  // simple, threeRings and overflow handed on; two hang-ups over a minute.
  assert.deepEqual(plain(o[13 - 2]).slice(0, 4), [5, 3, 2, '0:01:20']);
  // The CSR block: Ann's pick-up (leg 4) + Cal's backup pick-up (leg 5) + the two hang-ups.
  assert.deepEqual(plain(o[35 - 2]).slice(0, 3), [4, 2, 2]);
  // Bea's answered direct call is a miscellaneous CSR call; no ring row is counted as an internal one.
  assert.equal(o[36 - 2][1], 1);
  assert.equal(o[37 - 2][1], 0);
});

test('inbound capture: one record per call, with the right ending and queues', function () {
  const recs = h.call('buildInboundCallRecords_', CONV.rows);
  assert.equal(recs.length, 9);
  const got = {}; recs.forEach((r) => { got[r.callStart] = [r.disposition, r.abandonStage || '', r.entryQueue || '', r.numQueues, r.waitSeconds].join(' '); });
  // Capture times are Central; one line per call, ten minutes apart from 11:00.
  const lines = recs.slice().sort((a, b) => (a.callStart < b.callStart ? -1 : 1)).map((r) => got[r.callStart]);
  assert.deepEqual(plain(lines).map((s) => s.replace(/ \S+$/, '')), [
    'answered  A_Q_CSR 1', 'answered  A_Q_CSR 1', 'abandoned queue A_Q_CSR 1', 'abandoned queue A_Q_CSR 1', 'abandoned ivr  0',
    'answered   0', 'abandoned ivr  0', 'abandoned ivr  0', 'answered  A_Q_CSR 2']);
  assert.equal(recs.every((r) => r.dialIn === '18885550100'), true);
});

test('outbound, direct and CDR Output: dials and direct-line calls are found, queue calls are not direct', function () {
  const ob = h.call('buildOutboundCallRecords_', CONV.rows);
  assert.deepEqual(plain(ob).map((r) => [r.agentName, r.connected, r.talkSeconds, r.ringSeconds]), [['Ann Agent', true, 25, 5], ['Ann Agent', false, 0, 70], ['Ann Agent', false, 0, 3]]);
  const person = (n) => ({ name: n, dept: 'CSR' });
  const dc = h.call('computeDirectCallMetrics', GRID, { extToAgent: { 101: person('Ann Agent'), 102: person('Bea Bell'), 103: person('Cal Cole') },
    queueExtSet: new Set(['900', '901']), exclusions: new Set() });
  const by = {}; plain(dc.rows).forEach((r) => { by[r.agent] = r; });
  assert.deepEqual([by['Bea Bell'].ib_ext_answered, by['Bea Bell'].ib_ext_missed_free, by['Bea Bell'].ib_ext_talk_sec], [1, 1, 45]);
  assert.deepEqual([by['Ann Agent'].ob_ext_total, by['Ann Agent'].ob_ext_connected, by['Ann Agent'].ib_ext_answered], [3, 1, 0]);
  assert.equal(by['Cal Cole'], undefined, 'queue calls only');
  const cfg = makeFakeSpreadsheet({ sheets: { 'DO NOT EDIT!': ROSTER } }).getSheetByName('DO NOT EDIT!');
  const m = h.call('calculateMetricsInMemory', GRID, cfg);
  assert.equal(m.Agents.QR[m.Agents.Names.indexOf('Ann Agent')][0], 3, 'CDR Output counts an outgoing call only on Context "N/A" and a "+" number');
});

// ---- the two menu tools ------------------------------------------------------

const LOOK = { rosterRead: true, roster: { names: { 'Ann Agent': true }, extsOfName: { 'Ann Agent': ['101'] } }, canonical: (n) => n,
  isQueue: OPTS.isQueue, onRoster: (n) => n === 'Ann Agent' };
function withTools(o, fn) {
  const keep = { f: h.ctx.UrlFetchApp, s: h.ctx.hpSay_, l: h.ctx.rcLiveLookups_, a: h.ctx.SpreadsheetApp }, said = [], seen = [];
  h.ctx.hpSay_ = (t, x) => said.push(x); h.ctx.rcLiveLookups_ = () => LOOK;
  h.ctx.SpreadsheetApp = Object.assign({}, keep.a, { getActiveSpreadsheet: () => o.ss, getUi: () => { throw new Error('no ui'); } });
  h.ctx.UrlFetchApp = { fetch: function (url, opts) {
    seen.push(opts.method + ' ' + url);
    const body = /oauth\/token/.test(url) ? { access_token: 'TOKENVALUE' } : /extension\?/.test(url) ? { records: EXTS, paging: { totalPages: 1 } }
      : /call-log\?/.test(url) ? { records: o.calls, paging: { totalPages: o.pages || 1 } } : {};
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify(body), getHeaders: () => ({}) };
  } };
  Object.assign(h.state.props, { RC_CLIENT_ID: 'cid', RC_CLIENT_SECRET: 'SECRETVALUE', RC_JWT: 'JWTVALUE' });
  try { fn(said, seen); } finally {
    h.ctx.UrlFetchApp = keep.f; h.ctx.hpSay_ = keep.s; h.ctx.rcLiveLookups_ = keep.l; h.ctx.SpreadsheetApp = keep.a;
    ['RC_CLIENT_ID', 'RC_CLIENT_SECRET', 'RC_JWT'].forEach((k) => { delete h.state.props[k]; });
  }
}

test('the trial tool reads a day, writes nothing, and prints no caller, number or call id', function () {
  withTools({ calls: DAY.concat([call(0, 30, 'Missed', [step(4, 0, 30, 'Missed')]), call(0, 37, 'Voicemail', [])]) }, function (said, seen) {
    h.call('previewRingCentralDay', '2026-12-22');
    assert.match(said[0], /^2026-12-22 \(Central\)\. Nothing was written\.\nCalls read: 14\. Converted: 12/);
    assert.match(said[0], /1 sister-company \(UDC\), 0 fax/);
    assert.match(said[0], /NOT converted yet: 1\.\n {2}1 {2}went to voicemail/);
    assert.match(said[0], /read as phone menus.*IVR Introduction 3/);
    assert.match(said[0], /A_Q_CSR: 5 \/ 2 \/ 2 \(2\) \/ 1/);
    assert.match(said[0], /Ann Agent: 4 \/ 1 \/ 3/);
    assert.match(said[0], /HOW THE ROWS ARE WRITTEN/);
    assert.doesNotMatch(said[0], /Pat Caller|5550101|5550199|5550100|s-a786|s-out|SECRETVALUE|JWTVALUE|TOKENVALUE/);
    assert.deepEqual(seen.filter((s) => !/^get /.test(s)).map((s) => /oauth\/(token|revoke)$/.test(s)), [true, true]);
  });
  withTools({ calls: DAY, pages: 9 }, function (said) {
    h.call('previewRingCentralDay', '2026-12-22');
    assert.match(said[0], /ONLY PART OF THE DAY was read/);
  });
});

test('how 8x8 writes a day: the same tally over a real tab, in fixed words only', function () {
  const cell = (o) => { const r = new Array(44).fill('N/A'); Object.keys(o).forEach((k) => { r[C[k]] = o[k]; }); return r; };
  const rows = [
    cell({ CALL_ID: '1', LEG_ID: '3', DIRECTION: 'Incoming', TALK: '0:00:00', CALLEE_NAME: 'A_Q_CSR', CAUSE: 'Normal', CONTEXT: '900' }),
    cell({ CALL_ID: '1', LEG_ID: '4', DIRECTION: 'Incoming', TALK: '0:00:00', CALLEE_NAME: 'Backup CSR', CAUSE: 'Transfer' }),
    cell({ CALL_ID: '1', LEG_ID: '5', DIRECTION: 'Incoming', TALK: '0:01:00', CALLEE_NAME: 'Cal Cole', ANSWERED: 'Answered', CONTEXT: 'CallQueue (901)', DEPARTMENTS: 'Customer Success' }),
    cell({ CALL_ID: '2', LEG_ID: '1', PARENT_CALL_ID: '1', DIRECTION: 'Internal', CALLER: 'CallQueue (901)', CALLEE_NAME: 'Cal Cole', TALK: '0:00:00', ANSWERED: 'Answered', CONTEXT: 'Pat Caller 7705550101' }),
    cell({ CALL_ID: '3', LEG_ID: '1', DIRECTION: 'Outgoing', TALK: '0:01:00', CALLEE: '+17705550101', ANSWERED: 'Answered' }),
  ];
  const ss = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-12-21': [new Array(44).fill('h')].concat(rows) } });
  withTools({ ss }, function (said, seen) {
    const roles = plain(h.call('describe8x8Day', '2026-12-21'));
    assert.deepEqual(roles['A queue that passed the call to another queue'].f.Cause, { Normal: 1 });
    assert.deepEqual(roles['A queue that was answered'].f.Cause, { Transfer: 1 });
    assert.deepEqual([roles['A person who answered'].f.Context, roles['A person who answered'].f.Departments], [{ CallQueue: 1 }, { filled: 1 }]);
    assert.deepEqual(roles['A person rung by a queue'].f.Context, { 'other text': 1 });
    assert.equal(roles['An outgoing call'].n, 1);
    assert.doesNotMatch(said[0], /Pat Caller|5550101|Cal Cole|Customer Success/);
    assert.equal(seen.length, 0, 'no call to RingCentral');
    h.call('describe8x8Day', '2026-12-20');
    assert.match(said[1], /There is no Call_Legs_2026-12-20 tab/);
    h.call('describe8x8Day', 'yesterday');
    assert.match(said[2], /YYYY-MM-DD/);
  });
});

test('the converter is not wired: no import path calls it', function () {
  const fs = require('fs'), path = require('path'), dir = path.resolve(__dirname, '../../apps-script/cdr-import');
  fs.readdirSync(dir).filter((f) => /\.js$/.test(f) && f !== 'ringCentralCalls.js').forEach(function (f) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /rcConvertDay_|rcCallRows_/, f);
  });
});
