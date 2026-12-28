'use strict';

// Unit coverage of the direct-extension call metrics engine
// (cdr-import/directCallMetrics.js) -- the busy/overlap carve-out, the
// internal/external split, the work-window filter, and dedup. The engine is a
// PURE function so it loads + runs in the vm with no Apps Script services.
// See docs/direct-extension-metrics-design.md for the approved definitions.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');

const h = loadGas({ project: 'cdr-import', files: ['directCallMetrics.js'] });
const compute = h.fn('computeDirectCallMetrics');

// Roster: Anna ext 101 (CSR), Bob ext 102 (CSR). External callers are phones.
const MAPS = {
  extToAgent: { '101': { name: 'Anna', dept: 'CSR' }, '102': { name: 'Bob', dept: 'CSR' } },
  queueExtSet: new Set(['103']),
  exclusions: new Set(['103']),
};

// Raw Data row (>=26 cols). Indices match the engine's column map.
function row(o) {
  const r = new Array(26).fill('');
  r[0]  = o.cid || '';
  r[2]  = o.start || '';                 // "MM/DD/YYYY H:MM:SS"
  r[3]  = o.connected || '';             // CONNECTED (answer time) -- S2C-5
  r[4]  = o.stop || '';                  // STOP
  r[5]  = o.dir || '';                   // Incoming | Internal | Outgoing
  r[6]  = o.talk || '';                  // H:MM:SS
  r[7]  = o.callTime || '';              // H:MM:SS (ring/hold duration)
  // DCA-2: a real leg names the person on a roster extension (8x8's display
  // name), so an unnamed fixture side on a roster extension gets that name;
  // pass `callerName: ''` / `calleeName: ''` explicitly for a BLANK-name leg.
  const nameOf = function (ext, given) {
    if (given !== undefined) return given;
    const k = String(ext || '');
    const a = MAPS.extToAgent[k] || (typeof D2MAPS !== 'undefined' && D2MAPS.extToAgent[k]);
    return a ? a.name : '';
  };
  r[8]  = o.caller || '';                // CALLER ext/number (col I)
  r[9]  = nameOf(o.caller, o.callerName); // CALLER NAME (col J)
  r[10] = o.callee || '';               // CALLEE ext/number (col K)
  r[11] = nameOf(o.callee, o.calleeName); // CALLEE NAME (col L) -- e.g. 'A_Q_CSR'
  r[13] = o.ctx || '';                   // CONTEXT ('CallQueue...' => queue leg)
  r[14] = o.parent || '';                // PARENT_CALL (col O)
  r[22] = o.callerId || '';              // CALLER_ID (col W) -- DQE queue marker
  r[23] = o.missed ? 'Missed' : '';
  r[25] = o.answered ? 'Answered' : '';
  return r;
}
function grid(rows) { return [new Array(26).fill('')].concat(rows); }
function rowFor(res, agent) { return res.rows.filter(function (r) { return r.agent === agent; })[0]; }

const D = '03/09/2026 ';   // date prefix; 10:00:00 -> 36000s (in 6:30-15:00 window)

test('inbound external answered -> ib_ext_answered + talk', function () {
  const res = compute(grid([
    row({ cid: 'A', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:00', caller: '+15551234567', callee: '101', answered: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_answered, 1);
  assert.equal(a.ib_ext_talk_sec, 60);
  assert.equal(a.ib_ext_missed_free, 0);
  assert.equal(a.ib_ext_missed_busy, 0);
});

test('inbound missed with no overlap -> missed_free', function () {
  const res = compute(grid([
    row({ cid: 'A', start: D + '10:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_missed_free, 1);
  assert.equal(a.ib_ext_missed_busy, 0);
});

test('inbound missed while on another (outbound) call -> missed_busy', function () {
  const res = compute(grid([
    // Anna on an outbound call 10:00:00 -> 10:05:00 (300s talk).
    row({ cid: 'OUT', start: D + '10:00:00', dir: 'Outgoing', talk: '0:05:00', callTime: '0:05:00', caller: '101', callee: '+15559999999' }),
    // Inbound ring at 10:02:00 (mid-call) -> excused.
    row({ cid: 'IN', start: D + '10:02:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_missed_busy, 1);
  assert.equal(a.ib_ext_missed_free, 0);
});

test('miss within the 5s wrap-up tail -> busy; miss past the tail -> free', function () {
  // Anna on a call 10:00:00 -> 10:05:00. Tail extends busy to 10:05:05.
  const busyLeg = row({ cid: 'C1', start: D + '10:00:00', dir: 'Outgoing', talk: '0:05:00', callTime: '0:05:00', caller: '101', callee: '+15559999999' });

  const inTail = compute(grid([busyLeg,
    row({ cid: 'R', start: D + '10:05:03', dir: 'Incoming', callTime: '0:00:10', caller: '+15551112222', callee: '101', missed: true }),
  ]), MAPS, {});
  assert.equal(rowFor(inTail, 'Anna').ib_ext_missed_busy, 1, 'ring 3s after hangup is within the 5s tail');

  const pastTail = compute(grid([busyLeg,
    row({ cid: 'R', start: D + '10:05:08', dir: 'Incoming', callTime: '0:00:10', caller: '+15551112222', callee: '101', missed: true }),
  ]), MAPS, {});
  assert.equal(rowFor(pastTail, 'Anna').ib_ext_missed_free, 1, 'ring 8s after hangup is past the tail');
});

test('a ring whose CALLER is a queue extension is NOT a direct inbound (queue leak fix)', function () {
  // 103 is the CS-queue ext (in queueExtSet). A "ring" from 103 -> agent is the
  // queue distributing a call, not a direct inbound miss against the agent.
  const res = compute(grid([
    row({ cid: 'Q1', start: D + '11:07:45', dir: 'Internal', callTime: '0:00:20', caller: '103', callee: '101', missed: true }),
  ]), MAPS, {});
  assert.equal(rowFor(res, 'Anna'), undefined, 'ring from queue ext 103 is excluded from direct inbound');
});

test('answered queue call: the agent Outgoing talk leg is NOT a direct outbound (sibling-leg queue fix)', function () {
  // Leg 1 marks the whole call as a queue call (callee 103 / name A_Q_CSR);
  // Leg 4 (same call id) is the agent answering, shown as Outgoing with the
  // talk time -> must NOT count as a direct outbound.
  const res = compute(grid([
    row({ cid: 'QC', start: D + '10:00:00', dir: 'Incoming', caller: '+15551234567', callee: '103', calleeName: 'A_Q_CSR' }),
    row({ cid: 'QC', start: D + '10:00:15', dir: 'Outgoing', talk: '0:04:00', callTime: '0:04:00', caller: '101', callee: '+15551234567' }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.ok(!a || (a.ob_ext_total === 0 && a.ob_int_total === 0),
    'the answered-queue-call Outgoing leg is not counted as a direct outbound');
});

test('queue identified by CALLER_ID marker (A_Q_*) also excludes the call', function () {
  const res = compute(grid([
    row({ cid: 'QW', start: D + '10:30:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', callerId: 'A_Q_CSR', missed: true }),
  ]), MAPS, {});
  assert.equal(rowFor(res, 'Anna'), undefined, 'CALLER_ID A_Q_CSR marks it a queue call, not a direct miss');
});

test('a QUEUE call the agent was on makes them busy for a direct miss', function () {
  const res = compute(grid([
    // Queue leg (ctx CallQueue) Anna answered 10:00:00 -> 10:03:00.
    row({ cid: 'Q', start: D + '10:00:00', dir: 'Incoming', talk: '0:03:00', callTime: '0:03:00', caller: '103', callee: '101', ctx: 'CallQueue(103)', answered: true }),
    // Direct inbound ring at 10:01:30 -> excused (busy on the queue call).
    row({ cid: 'IN', start: D + '10:01:30', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_missed_busy, 1);
  // The queue call itself must NOT be counted as a direct inbound event.
  assert.equal(a.ib_ext_answered, 0);
  assert.equal(a.ib_int_answered, 0);
});

test('hold time extends the busy window', function () {
  const res = compute(grid([
    // Talk 60s + hold 240s (callTime 300) starting 10:00:00 -> busy until 10:05:00.
    row({ cid: 'H', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:05:00', caller: '+15558888888', callee: '101', answered: true }),
    // Ring at 10:04:00 -- during the HOLD portion (past talk-end 10:01:00) -> busy.
    row({ cid: 'IN', start: D + '10:04:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  assert.equal(rowFor(res, 'Anna').ib_ext_missed_busy, 1);
});

test('S2C-5: busy runs from ANSWER -- a miss during the other call\'s RINGING is missed_free', function () {
  // Anna's other call rang 10:00:00-10:00:40 and was answered at 10:00:40,
  // ending 10:03:00. A direct ring at 10:00:10 came in while that call was
  // still RINGING -- she was free to pick it up, so it is her miss.
  const res = compute(grid([
    row({ cid: 'OTHER', start: D + '10:00:00', connected: D + '10:00:40', stop: D + '10:03:00',
          dir: 'Incoming', talk: '0:02:20', callTime: '0:03:00', caller: '+15550001111', callee: '101', answered: true }),
    row({ cid: 'MISS', start: D + '10:00:10', dir: 'Incoming', callTime: '0:00:15',
          caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_missed_free, 1, 'rang while the other call was still ringing, not answered');
  assert.equal(a.ib_ext_missed_busy, 0);
});

test('S2C-5: a ring AFTER the answer is still excused (busy on the answered call)', function () {
  const res = compute(grid([
    row({ cid: 'OTHER', start: D + '10:00:00', connected: D + '10:00:40', stop: D + '10:03:00',
          dir: 'Incoming', talk: '0:02:20', callTime: '0:03:00', caller: '+15550001111', callee: '101', answered: true }),
    row({ cid: 'MISS', start: D + '10:01:00', dir: 'Incoming', callTime: '0:00:15',
          caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_missed_busy, 1);
  assert.equal(a.ib_ext_missed_free, 0);
});

test('internal vs external split (Internal -> int, Incoming -> ext)', function () {
  const res = compute(grid([
    row({ cid: 'I1', start: D + '11:00:00', dir: 'Internal', callTime: '0:00:15', caller: '102', callee: '101', missed: true }),
    row({ cid: 'E1', start: D + '11:01:00', dir: 'Incoming', callTime: '0:00:15', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_int_missed_free, 1);
  assert.equal(a.ib_ext_missed_free, 1);
});

test('multi-leg inbound call is deduped to one event', function () {
  const res = compute(grid([
    row({ cid: 'M', start: D + '10:00:00', dir: 'Incoming', callTime: '0:00:10', caller: '+15551234567', callee: '101', missed: true }),
    row({ cid: 'M', start: D + '10:00:05', dir: 'Incoming', callTime: '0:00:12', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  assert.equal(rowFor(res, 'Anna').ib_ext_missed_free, 1);
});

test('outbound is activity only: total / connected / talk, int vs ext callee', function () {
  const res = compute(grid([
    // external connected
    row({ cid: 'O1', start: D + '09:00:00', dir: 'Outgoing', talk: '0:02:00', callTime: '0:02:00', caller: '101', callee: '+15559999999' }),
    // external no-answer (talk 0) -> total++ but not connected
    row({ cid: 'O2', start: D + '09:05:00', dir: 'Outgoing', callTime: '0:00:25', caller: '101', callee: '+15557777777' }),
    // internal connected (callee is a known ext)
    row({ cid: 'O3', start: D + '09:10:00', dir: 'Outgoing', talk: '0:00:30', callTime: '0:00:30', caller: '101', callee: '102' }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ob_ext_total, 2);
  assert.equal(a.ob_ext_connected, 1);
  assert.equal(a.ob_ext_talk_sec, 120);
  assert.equal(a.ob_int_total, 1);
  assert.equal(a.ob_int_connected, 1);
  assert.equal(a.ob_int_talk_sec, 30);
});

test('rings outside the 6:30-15:00 work window are NOT counted', function () {
  const res = compute(grid([
    row({ cid: 'EARLY', start: D + '05:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
    row({ cid: 'LATE',  start: D + '16:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a, undefined, 'no in-window direct events -> Anna has no row');
});

test('busy detection uses calls even when they START before the window', function () {
  const res = compute(grid([
    // Outbound call starts 6:25 (before window) and runs to 6:35.
    row({ cid: 'PRE', start: D + '06:25:00', dir: 'Outgoing', talk: '0:10:00', callTime: '0:10:00', caller: '101', callee: '+15559999999' }),
    // In-window ring at 6:32 -> excused (agent still on the pre-window call).
    row({ cid: 'IN', start: D + '06:32:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  assert.equal(rowFor(res, 'Anna').ib_ext_missed_busy, 1);
});

test('collectSamples: examples are gathered, and a missed_busy sample names its blocker', function () {
  const res = compute(grid([
    row({ cid: 'OUT', start: D + '10:00:00', dir: 'Outgoing', talk: '0:05:00', callTime: '0:05:00', caller: '101', callee: '+15559999999' }),
    row({ cid: 'IN',  start: D + '10:02:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
    row({ cid: 'FREE', start: D + '13:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15558887777', callee: '101', missed: true }),
  ]), MAPS, { collectSamples: true });
  const s = res.meta.samples;
  assert.ok(s, 'samples present when collectSamples=true');
  assert.equal(s.ib_missed_busy.length, 1);
  assert.equal(s.ib_missed_free.length, 1);
  assert.equal(s.ob_connected.length, 1);
  const busy = s.ib_missed_busy[0];
  assert.equal(busy.callId, 'IN');
  assert.equal(busy.blockedByCallId, 'OUT', 'missed_busy sample names the blocking call id for Raw Data verification');
  assert.equal(busy.caller, '+15551234567');
});

test('no samples collected by default (collectSamples off)', function () {
  const res = compute(grid([
    row({ cid: 'A', start: D + '10:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551234567', callee: '101', missed: true }),
  ]), MAPS, {});
  assert.equal(res.meta.samples, undefined);
});

test('dcBuildExtMaps_ splits a comma-joined queue-ext cell (103,108) into individual exts', function () {
  // Minimal fake DO NOT EDIT! sheet: row 1 = headers, row 2 = a queue-map row
  // whose col B is the combined CSR queue exts "103,108".
  function fakeConfig(grid) {
    return {
      getLastRow: function () { return grid.length; },
      // F-19: dcBuildExtMaps_ now sizes the roster read from getLastColumn
      // (dept block truncated at the first blank header) instead of a
      // hard-coded 14 columns.
      getLastColumn: function () {
        return grid.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
      },
      getRange: function (r, c, nr, nc) {
        return { getValues: function () {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const rowArr = grid[r - 1 + i] || [];
            const slice = [];
            for (let j = 0; j < nc; j++) { const v = rowArr[c - 1 + j]; slice.push(v != null ? v : ''); }
            out.push(slice);
          }
          return out;
        } };
      },
    };
  }
  const maps = h.fn('dcBuildExtMaps_')(fakeConfig([
    ['Queue', 'Ext'],
    ['A_Q_CustomerSuccess', '103,108'],
  ]));
  assert.ok(maps.queueExtSet.has('103'), 'first ext split out');
  assert.ok(maps.queueExtSet.has('108'), 'second ext split out');
});

test('answer rate inputs: answered excluded-from-rate busy miss surfaced separately', function () {
  const res = compute(grid([
    row({ cid: 'A1', start: D + '12:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:00', caller: '+1551', callee: '101', answered: true }),
    row({ cid: 'A2', start: D + '12:10:00', dir: 'Incoming', callTime: '0:00:20', caller: '+1552', callee: '101', missed: true }),  // free
    // busy miss during A1's window-overlapping... use a separate busy source:
    row({ cid: 'B0', start: D + '12:20:00', dir: 'Outgoing', talk: '0:05:00', callTime: '0:05:00', caller: '101', callee: '+1559' }),
    row({ cid: 'A3', start: D + '12:22:00', dir: 'Incoming', callTime: '0:00:20', caller: '+1553', callee: '101', missed: true }),  // busy
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  // answered=1, missed_free=1, missed_busy=1.
  assert.equal(a.ib_ext_answered, 1);
  assert.equal(a.ib_ext_missed_free, 1);
  assert.equal(a.ib_ext_missed_busy, 1);
  // The dashboard rate (Phase 2) = answered/(answered+missed_free) = 1/2 = 50%,
  // with the 1 busy miss surfaced but excluded -- pinned here as the contract.
  const denom = a.ib_ext_answered + a.ib_ext_missed_free;
  assert.equal(a.ib_ext_answered / denom, 0.5);
});

// -- F-3: refresh-in-window delete must survive Sheets date coercion ---------
// Col B is written as an "M/D/YYYY" string, but Sheets coerces it to a Date
// value; the old getValues()+String() compare never matched, so the delete
// was a silent no-op and every re-import appended a duplicate row set.

const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

test('F-3: dcDateIso_ normalizes padded/unpadded M/D/YYYY to ISO', function () {
  const iso = h.fn('dcDateIso_');
  assert.equal(iso('6/22/2026'), '2026-06-22');
  assert.equal(iso('06/22/2026'), '2026-06-22');
  assert.equal(iso(''), '');
});

test('F-3: dcWriteSheet_ deletes the date\'s existing rows even when Sheets coerced col B to Dates', function () {
  // Existing sheet: two rows for 06/22 (coerced -> Date values whose
  // DISPLAY is the unpadded "6/22/2026") + one row for 06/21 (kept).
  const HEADERS = new Array(18).fill('h');
  const dOld = new Date(2026, 5, 22);   // what a coerced "06/22/2026" reads back as
  const mk = function (dateVal, agent) {
    const r = new Array(18).fill(0);
    r[0] = 'June 2026'; r[1] = dateVal; r[2] = 'CSR'; r[3] = agent;
    return r;
  };
  const values   = [HEADERS, mk(dOld, 'Anna'), mk(dOld, 'Bob'), mk(new Date(2026, 5, 21), 'Cara')];
  const displays = [HEADERS.slice(),
    ['June 2026', '6/22/2026', 'CSR', 'Anna'].concat(new Array(14).fill('0')),
    ['June 2026', '6/22/2026', 'CSR', 'Bob'].concat(new Array(14).fill('0')),
    ['June 2026', '6/21/2026', 'CSR', 'Cara'].concat(new Array(14).fill('0'))];
  const ss = makeFakeSpreadsheet({
    sheets: { 'Direct Call History': { values: values, displays: displays } },
  });
  const res = h.fn('dcWriteSheet_')(ss, [
    { dept: 'CSR', agent: 'Anna',
      ib_int_answered: 1, ib_int_missed_free: 0, ib_int_missed_busy: 0, ib_int_talk_sec: 5,
      ib_ext_answered: 2, ib_ext_missed_free: 1, ib_ext_missed_busy: 0, ib_ext_talk_sec: 60,
      ob_int_total: 0, ob_int_connected: 0, ob_int_talk_sec: 0,
      ob_ext_total: 1, ob_ext_connected: 1, ob_ext_talk_sec: 30 },
  ], 'June 2026', '06/22/2026');
  assert.equal(res.written, 1);
  assert.equal(res.deleted, 2, 'C-5: the refresh reports how many existing rows it removed');
  const data = ss.getSheetByName('Direct Call History')._data;
  // header + Cara's 06/21 row + the ONE fresh 06/22 row (both stale
  // 06/22 rows deleted -- pre-fix this would be 5 rows, dupes kept).
  assert.equal(data.length, 3);
  const agents = data.slice(1).map(function (r) { return r[3]; }).sort();
  assert.equal(JSON.stringify(agents), JSON.stringify(['Anna', 'Cara']));
});

test('R39: dcWriteSheet_ deletes the date as contiguous BLOCKS bottom-up, never one row at a time', function () {
  const HEADERS = new Array(18).fill('h');
  const mk = function (date, agent) {
    const r = new Array(18).fill(0);
    r[0] = 'June 2026'; r[1] = date; r[2] = 'CSR'; r[3] = agent;
    return r;
  };
  // rows 2..8: T T O T O O T  -> blocks [2,2] [5,1] [8,1]
  const grid = [HEADERS, mk('6/22/2026', 'a'), mk('6/22/2026', 'b'), mk('6/21/2026', 'c'),
                mk('6/22/2026', 'd'), mk('6/21/2026', 'e'), mk('6/23/2026', 'f'), mk('6/22/2026', 'g')];
  const ss = makeFakeSpreadsheet({ sheets: { 'Direct Call History': grid } });
  const sh = ss.getSheetByName('Direct Call History');
  const calls = [];
  const inner = sh.deleteRows;
  sh.deleteRows = function (r, n) { calls.push([r, n]); return inner.call(this, r, n); };
  sh.deleteRow = function () { throw new Error('per-row deleteRow must not be used (R39)'); };
  const res = h.fn('dcWriteSheet_')(ss, [], 'June 2026', '06/22/2026');
  assert.equal(res.deleted, 4, 'the removed count keeps its C-5 meaning');
  assert.equal(res.written, 0);
  assert.deepEqual(calls, [[8, 1], [5, 1], [2, 2]], 'contiguous blocks, deleted bottom-up');
  assert.deepEqual(sh._data.slice(1).map(function (r) { return r[3]; }), ['c', 'e', 'f'], 'the other dates survive in order');
});

test('F-19: dcBuildExtMaps_ reads past 14 dept columns and stops at the first blank header', function () {
  // 16 dept columns (F..U) with agents in cols 14-16 -- the old hard-coded
  // 14-col read silently dropped everything past col S. A blank header ends
  // the dept block (conventions.md), so the reference block beyond it (the
  // insurance columns) must NOT be parsed even though its header is set.
  const header = ['Queue', 'Ext', '', '', ''];       // cols A-E
  const agentsRow = ['A_Q_X', '900', '', '', ''];
  for (let d = 1; d <= 16; d++) {
    header.push('Dept' + d);
    agentsRow.push('Agent' + d + ', ' + (200 + d));
  }
  header.push('');                                    // the block-ending blank (col V+16)
  agentsRow.push('');
  header.push('SomeInsurer');                         // unrelated reference block
  agentsRow.push('+15559998888, 42');                 // must NOT become an agent
  function fakeConfig(grid) {
    return {
      getLastRow: function () { return grid.length; },
      getLastColumn: function () {
        return grid.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
      },
      getRange: function (r, c, nr, nc) {
        return { getValues: function () {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const rowArr = grid[r - 1 + i] || [];
            const slice = [];
            for (let j = 0; j < nc; j++) { const v = rowArr[c - 1 + j]; slice.push(v != null ? v : ''); }
            out.push(slice);
          }
          return out;
        } };
      },
    };
  }
  const maps = h.fn('dcBuildExtMaps_')(fakeConfig([header, agentsRow]));
  // Agents 15 and 16 (beyond the old 14-col cap) are now mapped.
  assert.equal(maps.extToAgent['215'].name, 'Agent15');
  assert.equal(maps.extToAgent['216'].name, 'Agent16');
  assert.equal(maps.extToAgent['216'].dept, 'Dept16');
  // Nothing past the blank header leaked in (the insurer cell has a comma
  // and would have parsed as name/ext under a naive full-width read).
  assert.equal(maps.extToAgent['42'], undefined);
});

test('F-26: phone masks keep extensions but reduce full numbers to last-4', function () {
  const mask = h.fn('dcMaskPhone_');
  assert.equal(mask('+15551234567'), '…4567');
  assert.equal(mask('101'), '101');                  // ext passes through
  assert.equal(mask(''), '');
  const maskText = h.fn('dcMaskPhonesInText_');
  const out = maskText('busy 12:00-12:05 +15551234567->101');
  assert.ok(out.indexOf('+15551234567') === -1, 'raw number removed');
  assert.ok(out.indexOf('…4567') !== -1, 'last-4 kept');
  assert.ok(out.indexOf('101') !== -1, 'extension kept');
});

// ── PC-4 (broad-scan 2026-10-01): direction by call group, answered needs talk ──
// outboundCalls.js's rule: a group with ANY Incoming leg is inbound, because an
// answered inbound call carries the agent's own Outgoing talk leg. The Direct
// engine guarded that for QUEUE calls only.

test('PC-4: a NON-queue inbound call\'s Outgoing talk leg is not a fake outbound, and its talk counts once', function () {
  const res = compute(grid([
    row({ cid: 'DC', start: D + '10:00:00', dir: 'Incoming', talk: '0:04:00', callTime: '0:04:00',
          caller: '+15551234567', callee: '101', answered: true }),
    row({ cid: 'DC', start: D + '10:00:02', dir: 'Outgoing', talk: '0:04:00', callTime: '0:04:00',
          caller: '101', callee: '+15551234567' }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_answered, 1);
  assert.equal(a.ib_ext_talk_sec, 240);
  assert.equal(a.ob_ext_total, 0, 'pre-PC-4: ob_ext_total=1, connected, talk 240 counted again');
  assert.equal(a.ob_ext_talk_sec, 0);
});

test('PC-4: the S2C-1 shape -- talk ONLY on the agent\'s Outgoing leg -- is an ANSWERED inbound, not a miss', function () {
  const res = compute(grid([
    row({ cid: 'DC2', start: D + '10:10:00', dir: 'Incoming', callTime: '0:00:12',
          caller: '+15551234567', callee: '101' }),
    row({ cid: 'DC2', start: D + '10:10:12', dir: 'Outgoing', talk: '0:03:00', callTime: '0:03:00',
          caller: '101', callee: '+15551234567' }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_answered, 1, 'pre-PC-4: ib missed_free=1 plus ob connected=1');
  assert.equal(a.ib_ext_missed_free, 0);
  assert.equal(a.ib_ext_talk_sec, 180);
  assert.equal(a.ob_ext_total, 0);
});

test('PC-4: an "Answered" leg with ZERO talk is not answered (the inbound capture\'s Talk>0 gate)', function () {
  const res = compute(grid([
    row({ cid: 'Z', start: D + '11:00:00', dir: 'Incoming', callTime: '0:00:08',
          caller: '+15551234567', callee: '101', answered: true }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_answered, 0, 'pre-PC-4: answered with 0 talk, dragging ATT down');
  assert.equal(a.ib_ext_missed_free, 1);
});

test('PC-4: a genuine outbound call (no Incoming leg in its group) still counts', function () {
  const res = compute(grid([
    row({ cid: 'OB', start: D + '12:00:00', dir: 'Outgoing', talk: '0:02:00', callTime: '0:02:00',
          caller: '101', callee: '+15559990000' }),
  ]), MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ob_ext_total, 1);
  assert.equal(a.ob_ext_connected, 1);
});

// ── D2 (owner 2026-10-21): the capture fixes ────────────────────────────────
// Every roster extension maps (a first extension beats a later one); a
// coworker dial logged Internal is the caller's internal outbound; one event
// per ROOT call; an anonymous inbound ring is kept (external); a dial to an
// unrostered extension-length number is internal.
const D2MAPS = {
  extToAgent: { '101': { name: 'Anna', dept: 'CSR' }, '111': { name: 'Anna', dept: 'CSR' }, '102': { name: 'Bob', dept: 'CSR' } },
  firstExtToAgent: { '101': { name: 'Anna', dept: 'CSR' }, '102': { name: 'Bob', dept: 'CSR' } },
  queueExtSet: new Set(['103']),
  exclusions: new Set(['103']),
};

test('D2: a coworker dial logged Internal counts for BOTH sides -- the callee\'s inbound and the caller\'s internal outbound', function () {
  const res = compute(grid([
    row({ cid: 'INT1', start: D + '09:00:00', dir: 'Internal', talk: '0:00:40', callTime: '0:00:40', caller: '101', callee: '102', answered: true }),
  ]), D2MAPS, {});
  assert.equal(rowFor(res, 'Bob').ib_int_answered, 1);
  const a = rowFor(res, 'Anna');
  assert.equal(a.ob_int_total, 1);
  assert.equal(a.ob_int_connected, 1);
  assert.equal(a.ob_int_talk_sec, 40);
  assert.equal(a.ob_ext_total, 0);
});

test('D2: an Outgoing leg and an Internal leg of ONE dial stay one outbound call', function () {
  const res = compute(grid([
    row({ cid: 'X', start: D + '09:00:00', dir: 'Outgoing', callTime: '0:00:05', caller: '101', callee: '102' }),
    row({ cid: 'Y', parent: 'X', start: D + '09:00:02', dir: 'Internal', talk: '0:01:00', callTime: '0:01:00', caller: '101', callee: '102', answered: true }),
  ]), D2MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ob_int_total, 1, 'one root call');
  assert.equal(a.ob_int_connected, 1);
  assert.equal(a.ob_int_talk_sec, 60);
});

test('D2: a ring on an agent\'s SECOND extension counts for her', function () {
  const res = compute(grid([
    row({ cid: 'S1', start: D + '09:10:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:00', caller: '+15551230000', callee: '111', answered: true }),
  ]), D2MAPS, {});
  assert.equal(rowFor(res, 'Anna').ib_ext_answered, 1);
});

test('D2: an anonymous / blank inbound ring is kept as external; a queue-named caller still is not', function () {
  const res = compute(grid([
    row({ cid: 'AN1', start: D + '09:20:00', dir: 'Incoming', callTime: '0:00:20', caller: 'Anonymous', callee: '101', missed: true }),
    row({ cid: 'AN2', start: D + '09:25:00', dir: 'Incoming', talk: '0:00:30', callTime: '0:00:30', caller: '', callee: '101', answered: true }),
    row({ cid: 'QN', start: D + '09:26:00', dir: 'Incoming', callTime: '0:00:20', caller: 'A_Q_CSR', callee: '102', missed: true }),
  ]), D2MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_missed_free, 1);
  assert.equal(a.ib_ext_answered, 1);
  assert.equal(rowFor(res, 'Bob'), undefined, 'a caller field naming a queue is never a direct call');
});

test('D2: two legs of ONE call to the agent are one event -- answered if either leg was, talk added per leg', function () {
  const res = compute(grid([
    row({ cid: 'L1', parent: 'P1', start: D + '09:30:00', dir: 'Incoming', talk: '0:00:40', callTime: '0:00:40', caller: '+15551231111', callee: '101', answered: true }),
    row({ cid: 'L2', parent: 'P1', start: D + '09:35:00', dir: 'Incoming', talk: '0:01:20', callTime: '0:01:20', caller: '+15551231111', callee: '101', answered: true }),
    row({ cid: 'M1', parent: 'P2', start: D + '10:00:00', dir: 'Incoming', callTime: '0:00:15', caller: '+15551232222', callee: '101', missed: true }),
    row({ cid: 'M2', parent: 'P2', start: D + '10:00:30', dir: 'Incoming', callTime: '0:00:15', caller: '+15551232222', callee: '101', missed: true }),
  ]), D2MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ib_ext_answered, 1, 'P1 once');
  assert.equal(a.ib_ext_talk_sec, 120, '40 + 80 s, both legs talked');
  assert.equal(a.ib_ext_missed_free, 1, 'P2 rang twice, one missed call');
});

test('D2: an outside call keeps its side when a later leg transfers it internally', function () {
  const res = compute(grid([
    row({ cid: 'X', start: D + '11:00:00', dir: 'Outgoing', talk: '0:01:00', callTime: '0:01:00', caller: '101', callee: '+15559990000' }),
    row({ cid: 'Y', parent: 'X', start: D + '11:01:00', dir: 'Internal', talk: '0:00:30', callTime: '0:00:30', caller: '101', callee: '102', answered: true }),
  ]), D2MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ob_ext_total, 1, 'one outside call');
  assert.equal(a.ob_int_total, 0);
  assert.equal(rowFor(res, 'Bob').ib_int_answered, 1, 'the coworker it reached still has it');
});

test('D2: a dial to an extension-length number no roster names is INTERNAL; a phone number stays external', function () {
  const res = compute(grid([
    row({ cid: 'U1', start: D + '09:40:00', dir: 'Outgoing', talk: '0:00:30', callTime: '0:00:30', caller: '101', callee: '555' }),
    row({ cid: 'U2', start: D + '09:45:00', dir: 'Outgoing', talk: '0:00:30', callTime: '0:00:30', caller: '101', callee: '+15559990000' }),
  ]), D2MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ob_int_total, 1);
  assert.equal(a.ob_ext_total, 1);
  assert.equal(h.call('dcOutboundSide_', 'Outgoing', '5551234', {}), 'ext', '7 digits is a phone number');
  assert.equal(h.call('dcOutboundSide_', 'Internal', '+15551234567', {}), 'int', 'the CDR said Internal');
});

test('D2: dcBuildExtMaps_ maps every extension, a FIRST extension beating a later one; the pre-D2 map is kept for the diagnosis', function () {
  const cfg = {
    getLastRow: () => 3, getLastColumn: () => 7,
    getRange: function (r, c, nr, nc) {
      const g = [['', '', '', '', '', 'CSR', 'Sales'], ['A_Q_CSR', '103', '', '', '', 'Anna, 101, 111', 'Cal, 201, 101'], ['', '', '', '', '', 'Bob, 102', '']];
      return { getValues: () => g.slice(r - 1, r - 1 + nr).map((row2) => row2.slice(c - 1, c - 1 + nc)) };
    },
  };
  const m = h.call('dcBuildExtMaps_', cfg);
  assert.deepEqual(Object.keys(m.extToAgent).sort(), ['101', '102', '111', '201']);
  assert.equal(m.extToAgent['111'].name, 'Anna');
  assert.equal(m.extToAgent['101'].name, 'Anna', 'Cal\'s spare 101 never takes over Anna\'s main line');
  assert.deepEqual(Object.keys(m.firstExtToAgent).sort(), ['101', '102', '201']);
});

// ── D0: the opt-in DIAGNOSE mode -- since D2, "what re-importing a pre-D2
// date changes": read-only counters from the SAME pass; rows never move.
const DIAG_GRID = grid([
  row({ cid: 'INT1', start: D + '09:00:00', dir: 'Internal', talk: '0:00:40', callTime: '0:00:40', caller: '101', callee: '102', answered: true }),
  row({ cid: 'SEC1', start: D + '09:10:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551230000', callee: '111', missed: true }),
  row({ cid: 'ANON', start: D + '09:20:00', dir: 'Incoming', callTime: '0:00:20', caller: 'Anonymous', callee: '101', missed: true }),
  row({ cid: 'L1', parent: 'P1', start: D + '09:30:00', dir: 'Incoming', callTime: '0:00:15', caller: '+15551231111', callee: '101', missed: true }),
  row({ cid: 'L2', parent: 'P1', start: D + '09:31:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:00', caller: '+15551231111', callee: '101', answered: true }),
  row({ cid: 'UNR', start: D + '09:40:00', dir: 'Outgoing', talk: '0:00:30', callTime: '0:00:30', caller: '101', callee: '555' }),
  row({ cid: 'LATE', start: D + '16:00:00', dir: 'Internal', callTime: '0:00:10', caller: '101', callee: '102' }),
]);

test('D0 diagnose: each counter catches what D2 counts differently, in window only, with sample ids', function () {
  const res = compute(DIAG_GRID, D2MAPS, { diagnose: true });
  const d = JSON.parse(JSON.stringify(res.meta.diag));
  assert.deepEqual(d.internalDial.agents[0], { agent: 'Anna', n: 1, samples: ['INT1'] });
  assert.equal(d.secondExtIn.total, 1);
  assert.equal(d.secondExtIn.agents[0].agent, 'Anna');
  assert.equal(d.anonymousIn.total, 1);
  assert.deepEqual(d.sameRootIn.agents[0], { agent: 'Anna', n: 1, samples: ['L2'] }, 'the second leg of P1 is the repeat');
  assert.equal(d.unrosteredOut.total, 1);
  assert.equal(d.scale.ibEvents, 4, 'Anna: SEC1, ANON, P1; Bob: INT1');
});

test('D0 diagnose: OFF by default, and ON never moves a row', function () {
  const off = compute(DIAG_GRID, D2MAPS, {});
  const on = compute(DIAG_GRID, D2MAPS, { diagnose: true });
  assert.equal(off.meta.diag, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(on.rows)), JSON.parse(JSON.stringify(off.rows)));
});

// The first live run (2026-10-20) put 90% of a day's outbound in internalDial
// -- far more than coworker dials -- so the counter says what those Internal
// legs REACH before anyone acts on the D2 rule (Operator State #80).
test('D0 diagnose: internalDial says what each Internal leg reaches, masked, with its context', function () {
  const res = compute(grid([
    row({ cid: 'R1', start: D + '09:00:00', dir: 'Internal', talk: '0:00:40', callTime: '0:00:40', caller: '101', callee: '102', calleeName: 'Bob', answered: true }),
    row({ cid: 'S1', start: D + '09:01:00', dir: 'Internal', callTime: '0:00:05', caller: '101', callee: '111' }),
    row({ cid: 'V1', start: D + '09:02:00', dir: 'Internal', callTime: '0:00:05', caller: '101', callee: '777', calleeName: 'Voicemail', ctx: 'VM' }),
    row({ cid: 'V2', start: D + '09:03:00', dir: 'Internal', callTime: '0:00:05', caller: '102', callee: '777', calleeName: 'Voicemail', ctx: 'VM' }),
    row({ cid: 'X1', start: D + '09:04:00', dir: 'Internal', talk: '0:00:10', callTime: '0:00:10', caller: '101', callee: '+15559990000', calleeName: 'Jane Customer', answered: true }),
    row({ cid: 'B1', start: D + '09:05:00', dir: 'Internal', callTime: '0:00:05', caller: '101', callee: '', calleeName: 'Park' }),
  ]), D2MAPS, { diagnose: true });
  const sh = JSON.parse(JSON.stringify(res.meta.diag.internalDialShape));
  assert.equal(res.meta.diag.internalDial.total, 4, 'DC-D2b: only the four legs to an extension are dials');
  assert.deepEqual([sh.legs, sh.dials], [6, 4], 'every Internal leg tallied; the dials named');
  assert.deepEqual([sh.rosterAgent, sh.self, sh.unrosteredExt, sh.outsideNumber, sh.other, sh.talked], [1, 1, 2, 1, 1, 2]);
  assert.deepEqual(sh.topCallees[0], { v: '777 "Voicemail"', n: 2 }, 'the busiest callee first, with its name');
  const labels = sh.topCallees.map((t) => t.v);
  assert.ok(labels.includes('(a roster agent)') && labels.includes('(own extension)'), 'roster callees by kind, not name');
  assert.ok(labels.includes('…0000'), 'an outside number is masked to its last 4');
  assert.ok(!labels.some((l) => /Jane/.test(l)), 'an outside number\'s name never reaches the log');
  assert.deepEqual(sh.topContexts, [{ v: '(blank)', n: 4 }, { v: 'VM', n: 2 }], 'contexts tallied, busiest first');
  const off = compute(grid([row({ cid: 'R1', start: D + '09:00:00', dir: 'Internal', caller: '101', callee: '102' })]), D2MAPS, {});
  assert.equal(off.meta.diag, undefined, 'still nothing without diagnose');
});

// DC-D2b (owner 2026-10-22): the live CDR logs a Call Recording leg for
// nearly every call -- and Voicemail / CallForking legs -- as Internal. The
// first D2 build counted each as the caller's outbound call (3694 legs, 90% of
// 2026-10-20's outbound; 92.5% recording legs). Only a DIAL to an extension is.
test('D2b: an Internal leg is the caller\'s outbound only when it dials an extension -- never a recording, voicemail or forked leg', function () {
  const res = compute(grid([
    row({ cid: 'REC1', start: D + '09:00:00', dir: 'Internal', callTime: '0:03:00', caller: '101', callee: 'CallRecording', calleeName: 'N/A', ctx: 'N/A' }),
    row({ cid: 'REC2', start: D + '09:05:00', dir: 'Internal', callTime: '0:03:00', caller: '101', callee: 'CallRecording (595)', calleeName: 'N/A', ctx: 'N/A' }),
    row({ cid: 'VM1', start: D + '09:10:00', dir: 'Internal', talk: '0:00:20', callTime: '0:00:20', caller: '101', callee: 'Voicemail (143)', calleeName: 'Anna', ctx: '143', answered: true }),
    row({ cid: 'FK1', start: D + '09:15:00', dir: 'Internal', callTime: '0:00:10', caller: '101', callee: '239', calleeName: 'Sam', ctx: 'CallForking' }),
    row({ cid: 'EXT1', start: D + '09:20:00', dir: 'Internal', talk: '0:00:30', callTime: '0:00:30', caller: '101', callee: '239', calleeName: 'Sam', ctx: 'N/A', answered: true }),
    row({ cid: 'CO1', start: D + '09:25:00', dir: 'Internal', talk: '0:00:40', callTime: '0:00:40', caller: '101', callee: '102', answered: true }),
  ]), D2MAPS, {});
  const a = rowFor(res, 'Anna');
  assert.equal(a.ob_int_total, 2, 'the unrostered extension and the coworker -- nothing else');
  assert.equal(a.ob_int_talk_sec, 70);
  assert.equal(a.ob_ext_total, 0);
  assert.equal(rowFor(res, 'Bob').ib_int_answered, 1, 'the coworker still has it as inbound');
  assert.equal(h.call('dcIsInternalDial_', ' 614 ', 'N/A'), true);
  assert.equal(h.call('dcIsInternalDial_', '5551234', ''), false, 'seven digits is no extension');
  assert.equal(h.call('dcIsInternalDial_', '', ''), false);
});

// Log hygiene (owner 2026-10-22): Apps Script formats a numeric %s argument as
// a Java double ("150.0 rows", "talk 182.0s"), and the outbound sample line
// printed the agent's NAME where its extension belonged.
function captureLogs(fn) {
  const logs = [];
  const real = h.ctx.Logger.log;
  h.ctx.Logger.log = function () { logs.push(Array.prototype.slice.call(arguments)); };
  try { fn(); } finally { h.ctx.Logger.log = real; }
  return logs;
}

test('logs: dcLog_ fills %s in JS -- Logger.log gets one finished string, numbers without ".0"', function () {
  const logs = captureLogs(() => h.call('dcLog_', 'runDirectCallBuild: %s rows for %s in %sms', 150, '10/20/2026', 13263));
  assert.deepEqual(logs, [['runDirectCallBuild: 150 rows for 10/20/2026 in 13263ms']]);
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../apps-script/cdr-import/directCallMetrics.js'), 'utf8');
  assert.equal((src.match(/Logger\.log\(/g) || []).length, 1, 'every log in the file goes through dcLog_ (its own call is the only one)');
});

test('logs: an outbound sample names the agent\'s extension, not the agent again', function () {
  const res = compute(grid([
    row({ cid: 'OB1', start: D + '10:00:00', dir: 'Outgoing', talk: '0:02:00', callTime: '0:02:00', caller: '101', callee: '+15559990000' }),
    row({ cid: 'OB2', start: D + '10:05:00', dir: 'Internal', callTime: '0:00:10', caller: '101', callee: '102' }),
  ]), D2MAPS, { collectSamples: true });
  const lines = captureLogs(() => h.call('dcLogSamples_', res.meta.samples)).map((a) => a.join(' '));
  assert.ok(lines.some((l) => /call OB1 \| Anna \(ext\) \| 10:00:00 ext 101 -> …0000 \| talk 120s$/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /call OB2 \| Anna \(int\) \| 10:05:00 ext 101 -> 102$/.test(l)), lines.join('\n'));
});

// The live CDR writes a call's CallRecording row under the SAME call id as the
// call it records. The diagnosis tallied one row per call id, so a recording
// row that came first hid the dial behind it (2026-10-20: "dials 60" next to
// internalDial 282). The build was never affected -- it keys events by root.
test('D0 diagnose: a recording row sharing the dial\'s call id hides nothing -- one tally per leg', function () {
  const res = compute(grid([
    row({ cid: 'C1', start: D + '09:00:00', dir: 'Internal', callTime: '0:01:00', caller: '101', callee: 'CallRecording', calleeName: 'N/A', ctx: 'N/A' }),
    row({ cid: 'C1', start: D + '09:00:00', dir: 'Internal', talk: '0:01:00', callTime: '0:01:00', caller: '101', callee: '239', calleeName: 'Sam', ctx: 'N/A', answered: true }),
    row({ cid: 'C2', start: D + '09:10:00', dir: 'Outgoing', talk: '0:02:00', callTime: '0:02:00', caller: '101', callee: '+15559990000' }),
    row({ cid: 'C2', start: D + '09:10:00', dir: 'Internal', callTime: '0:02:00', caller: '101', callee: 'CallRecording', calleeName: 'N/A', ctx: 'N/A' }),
  ]), D2MAPS, { diagnose: true });
  const d = JSON.parse(JSON.stringify(res.meta.diag));
  assert.equal(d.internalDial.total, 1);
  assert.deepEqual([d.internalDialShape.legs, d.internalDialShape.dials], [3, 1], 'the dial behind C1\'s recording row is tallied');
  const a = rowFor(res, 'Anna');
  assert.deepEqual([a.ob_int_total, a.ob_ext_total], [1, 1], 'the build: one internal dial, one outside call -- the recording rows add nothing');
  assert.equal(d.sameRootOut.total, 0, 'a shared call id is one event, never an extra leg');
});

// ── DCA-1 (owner 2026-10-27): an extension AND the name 8x8 puts on the leg ──
// Former employees stay on DO NOT EDIT! with their old extension; 8x8 gives
// the extension to someone else. Anna (CSR) left; ext 101 now rings Nina.
const J = (x) => JSON.parse(JSON.stringify(x));

test('DCA-1: a call to a former employee\'s extension, named for the new owner, is credited to NO ONE (not the former employee)', function () {
  const res = compute(grid([
    row({ cid: 'N1', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230000', callee: '101', calleeName: 'Nina New', answered: true }),
    row({ cid: 'N2', start: D + '10:10:00', dir: 'Outgoing', talk: '0:01:00', callTime: '0:01:05', caller: '101', callerName: 'Nina New', callee: '+15551230001' }),
  ]), MAPS, {});
  assert.equal(rowFor(res, 'Anna'), undefined, 'Anna left -- none of Nina\'s calls are hers');
  const at = J(res.meta.attribution);
  assert.equal(at.mismatch, 2);
  assert.deepEqual(at.mismatches.map((m) => [m.ext, m.rosterName, m.legName, m.n]), [['101', 'Anna', 'Nina New', 2]]);
  assert.ok(!JSON.stringify(at).includes('5551230'), 'no phone number in the tally');
});

test('DCA-1: when the new owner is ALSO on the roster with that extension, the call goes to them', function () {
  const maps = { extToAgent: { '101': { name: 'Anna', dept: 'CSR' } }, queueExtSet: new Set(), exclusions: new Set(),
    extCands: { '101': [{ name: 'Anna', dept: 'CSR' }, { name: 'Nina', dept: 'Sales' }] } };
  const res = compute(grid([
    row({ cid: 'M1', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230000', callee: '101', calleeName: 'Nina', answered: true }),
  ]), maps, {});
  assert.equal(rowFor(res, 'Anna'), undefined);
  const n = rowFor(res, 'Nina');
  assert.equal(n.dept, 'Sales');
  assert.equal(n.ib_ext_answered, 1);
  assert.equal(res.meta.attribution.otherCell, 1);
});

test('DCA-2: a blank or non-person name is credited by extension only when that extension named its roster person the same day', function () {
  const blanks = [
    row({ cid: 'B1', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230000', callee: '101', calleeName: '', answered: true }),
    row({ cid: 'B2', start: D + '10:05:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230001', callee: '101', calleeName: 'N/A', answered: true }),
    row({ cid: 'B3', start: D + '10:10:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230002', callee: '101', calleeName: 'Voicemail', answered: true }),
    row({ cid: 'B4', start: D + '10:15:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230003', callee: '101', calleeName: '+15551239999', answered: true }),
  ];
  // Only blank / non-person names on 101 all day: nobody shows it is still Anna's -> credited to no one.
  let res = compute(grid(blanks), MAPS, {});
  assert.equal(rowFor(res, 'Anna'), undefined, 'a reassigned extension\'s unnamed legs do not reach the former employee');
  assert.equal(res.meta.attribution.blankUnconfirmed, 4);
  assert.equal(res.meta.attribution.blank, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(res.meta.attribution.blankUnconfirmedBy)),
    [{ ext: '101', rosterName: 'Anna', n: 4, samples: ['B1', 'B2', 'B3', 'B4'] }]);
  // One leg that day names Anna on 101: the blank legs are hers again.
  res = compute(grid(blanks.concat([
    row({ cid: 'N1', start: D + '11:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230009', callee: '101', calleeName: 'Anna', answered: true }),
  ])), MAPS, {});
  assert.equal(rowFor(res, 'Anna').ib_ext_answered, 5);
  assert.equal(res.meta.attribution.blank, 4);
  assert.equal(res.meta.attribution.blankUnconfirmed, 0);
  // Somebody ELSE named on 101 proves nothing for Anna: the blanks stay uncredited.
  res = compute(grid(blanks.concat([
    row({ cid: 'N2', start: D + '11:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230009', callee: '101', calleeName: 'Nina New', answered: true }),
  ])), MAPS, {});
  assert.equal(rowFor(res, 'Anna'), undefined);
  assert.equal(res.meta.attribution.mismatch, 1);
  assert.equal(res.meta.attribution.blankUnconfirmed, 4);
  // The pre-DCA-1 rule (the diagnostic's comparison) still credits by extension.
  assert.equal(rowFor(compute(grid(blanks), MAPS, { extOnly: true }), 'Anna').ib_ext_answered, 4);
  assert.equal(h.call('dcPersonName_', 'A_Q_CSR'), '');
  assert.equal(h.call('dcPersonName_', 'CallRecording (595)'), '');
  assert.equal(h.call('dcPersonName_', 'Nina New'), 'Nina New');
});

test('DCA-1: the roster canonicalizer still matches a nickname variant (no false "somebody else")', function () {
  const maps = Object.assign({}, MAPS, { canon: (n) => (n === 'Anna Annie Lee' ? 'Anna' : n) });
  const res = compute(grid([
    row({ cid: 'K1', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230000', callee: '101', calleeName: 'Anna Annie Lee', answered: true }),
    row({ cid: 'K2', start: D + '10:05:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:10', caller: '+15551230001', callee: '101', calleeName: 'Anna', answered: true }),
  ]), maps, {});
  assert.equal(rowFor(res, 'Anna').ib_ext_answered, 2);
  assert.equal(res.meta.attribution.match, 2);
});

test('DCA-1: a named leg no longer makes the former employee BUSY (occupancy follows the person too)', function () {
  // Anna is still here on 101 in this fixture; a leg on 102 named for someone
  // who is not Bob must not count as Bob's busy time for Bob's missed ring.
  const res = compute(grid([
    row({ cid: 'O1', start: D + '10:00:00', connected: D + '10:00:00', stop: D + '10:05:00', dir: 'Outgoing', talk: '0:05:00', callTime: '0:05:00', caller: '102', callerName: 'Zed Other', callee: '+15551230000' }),
    row({ cid: 'O2', start: D + '10:01:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551230001', callee: '102', missed: true }),
  ]), MAPS, {});
  const b = rowFor(res, 'Bob');
  assert.equal(b.ib_ext_missed_free, 1, 'Zed\'s call on 102 is not Bob\'s, so the miss is not excused as busy');
  assert.equal(b.ob_ext_total, 0);
});

test('DCA-1: opts.extOnly is the pre-DCA-1 rule (what the diagnostic compares against)', function () {
  const g = grid([
    row({ cid: 'E1', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230000', callee: '101', calleeName: 'Nina New', answered: true }),
  ]);
  assert.equal(rowFor(compute(g, MAPS, { extOnly: true }), 'Anna').ib_ext_answered, 1);
  assert.equal(compute(g, MAPS, { extOnly: true }).meta.attribution, undefined);
});

test('DCA-1: dcBuildExtMaps_ lists EVERY roster cell on an extension (the old map still picks one)', function () {
  const cfg = {
    getLastRow: () => 3, getLastColumn: () => 7,
    getRange: function (r, c, nr, nc) {
      const g = [['', '', '', '', '', 'CSR', 'Sales'], ['A_Q_CSR', '103', '', '', '', 'Anna, 101', 'Nina, 101'], ['', '', '', '', '', 'Bob, 102, 111', '']];
      return { getValues: () => g.slice(r - 1, r - 1 + nr).map((row2) => row2.slice(c - 1, c - 1 + nc)) };
    },
  };
  const m = h.call('dcBuildExtMaps_', cfg);
  assert.deepEqual(J(m.extCands['101']), [{ name: 'Anna', dept: 'CSR' }, { name: 'Nina', dept: 'Sales' }]);
  assert.deepEqual(J(m.extCands['111']), [{ name: 'Bob', dept: 'CSR' }]);
  assert.equal(m.extToAgent['101'].name, 'Nina', 'the extension-only map is unchanged: the later column wins');
  assert.equal(typeof m.canon, 'function');
  assert.equal(m.canon('X Y'), 'X Y', 'no roster workbook -> identity');
});

test('DCA-1 step 0: the diagnostic folds days, lists shared extensions, the contested blank legs and the rows that change -- no numbers', function () {
  const maps = { extToAgent: { '101': { name: 'Anna', dept: 'CSR' }, '102': { name: 'Bob', dept: 'CSR' } }, queueExtSet: new Set(), exclusions: new Set(),
    extCands: { '101': [{ name: 'Anna', dept: 'CSR' }, { name: 'Ann Old', dept: 'Sales' }], '102': [{ name: 'Bob', dept: 'CSR' }] } };
  const day = (iso, rows) => ({ iso: iso, grid: grid(rows) });
  const t = J(h.call('dcAttributionAcrossDays_', [
    day('2026-03-09', [
      row({ cid: 'A1', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230000', callee: '101', calleeName: 'Nina New', answered: true }),
      row({ cid: 'A2', start: D + '10:05:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230001', callee: '101', calleeName: '', answered: true }),
      row({ cid: 'A3', start: D + '10:10:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230002', callee: '102', calleeName: 'Bob', answered: true }),
    ]),
    day('2026-03-10', [
      row({ cid: 'A4', start: '03/10/2026 10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230003', callee: '101', calleeName: 'Nina New', answered: true }),
      row({ cid: 'X9', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230004', callee: '101', calleeName: 'Nina New', answered: true }),   // a 03/09 leg on the 03/10 tab: dropped
    ]),
  ], maps));
  // DCA-2: A2's blank name on 101, a day 101 named only Nina New -> credited to no one.
  assert.deepEqual(t.days.map((d) => [d.iso, d.match, d.blank, d.blankUnconfirmed, d.mismatch]),
    [['2026-03-09', 1, 0, 1, 1], ['2026-03-10', 0, 0, 0, 1]]);
  assert.deepEqual(t.mismatches.map((m) => [m.ext, m.rosterName, m.legName, m.n, m.samples]), [['101', 'Anna', 'Nina New', 2, ['A1', 'A4']]]);
  assert.deepEqual(t.blankUnconfirmedBy.map((m) => [m.ext, m.rosterName, m.n, m.samples]), [['101', 'Anna', 1, ['A2']]]);
  assert.equal(t.blankUnconfirmed, 1);
  assert.deepEqual(t.shared.map((x) => x.ext), ['101']);
  assert.deepEqual(t.blankOnContested, [], 'no confirmed blank leg sits on a contested extension');
  assert.deepEqual(t.changes, [{ agent: 'Anna (CSR)', was: 3, now: 0 }]);
  assert.ok(!JSON.stringify(t).includes('555123'), 'no phone number anywhere in the result');
});

test('DCA-1 step 0: the log prints whole numbers and masks anything number-shaped', function () {
  const lines = [];
  const real = h.ctx.dcLog_;
  h.ctx.dcLog_ = function () { lines.push(Array.prototype.slice.call(arguments).join(' | ')); };
  try {
    h.call('dcLogAttribution_', { days: [{ iso: '2026-03-09', match: 1, blank: 2, otherCell: 0, mismatch: 3 }], match: 1, blank: 2, otherCell: 0, mismatch: 3,
      mismatches: [{ ext: '101', rosterName: 'Anna', legName: 'Nina New', n: 3, samples: ['A1'] }], moved: [], shared: [], blankOnContested: [], changes: [{ agent: 'Anna (CSR)', was: 4, now: 1 }] });
  } finally { h.ctx.dcLog_ = real; }
  const text = lines.join('\n');
  assert.match(text, /\| 101 \| Anna \| Nina New \| 3 \| A1/);
  assert.match(text, /rows that change.*\| 1 row\(s\)/);
  assert.match(text, /Anna \(CSR\) \| 4 \| 1/);
  assert.ok(!/\d\.0\b/.test(text), 'no ".0" counts: ' + text);
});

// ── DCA-3 / DCA-4 / DCA-5 (owner 2026-11-05) ────────────────────────────────
// DCA-3: 8x8 names a roster person the extension's cell does not list (a
// reassigned extension, or one no cell lists) -> the call is that person's.
// DCA-4: "Parker" is a person, not call park. DCA-5: Spanish + CSR -> CSR.
const RMAPS = {
  extToAgent: { '101': { name: 'Anna', dept: 'CSR' }, '102': { name: 'Bob', dept: 'CSR' }, '204': { name: 'Parker (Picasso) Roy', dept: 'Power' },
    '304': { name: 'Nancy', dept: 'Power' } },
  queueExtSet: new Set(['103']), exclusions: new Set(['103']),
  extCands: { '101': [{ name: 'Anna', dept: 'CSR' }], '102': [{ name: 'Bob', dept: 'CSR' }], '204': [{ name: 'Parker (Picasso) Roy', dept: 'Power' }],
    '304': [{ name: 'Camila', dept: 'Spanish' }, { name: 'Camila', dept: 'CSR' }, { name: 'Nancy', dept: 'Power' }] },
  nameCells: { 'Anna': [{ name: 'Anna', dept: 'CSR' }], 'Bob': [{ name: 'Bob', dept: 'CSR' }], 'Nina': [{ name: 'Nina', dept: 'Sales' }],
    'Parker (Picasso) Roy': [{ name: 'Parker (Picasso) Roy', dept: 'Power' }], 'Ivr Patel': [{ name: 'Ivr Patel', dept: 'Sales' }],
    'Nancy': [{ name: 'Nancy', dept: 'Power' }], 'Camila': [{ name: 'Camila', dept: 'Spanish' }, { name: 'Camila', dept: 'CSR' }] },
};

test('DCA-3: a reassigned extension\'s calls go to the roster person 8x8 names -- named, unnamed the same day, and on an extension no cell lists', function () {
  const res = compute(grid([
    // ext 101 is still listed under Anna (who left); 8x8 names Nina, who is on the Sales roster with no extension.
    row({ cid: 'R1', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230000', callee: '101', calleeName: 'Nina', answered: true }),
    // a blank-name leg on 101 the same day: 101 named only Nina today -> hers.
    row({ cid: 'R2', start: D + '10:10:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551230001', callee: '101', calleeName: '', missed: true }),
    // Nina on an extension no roster cell lists.
    row({ cid: 'R3', start: D + '10:20:00', dir: 'Outgoing', talk: '0:01:00', callTime: '0:01:05', caller: '150', callerName: 'Nina', callee: '+15551230002' }),
    // An outside caller whose caller-ID name happens to be a roster name is NOT her.
    row({ cid: 'R4', start: D + '10:30:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05', caller: '+15551230003', callerName: 'Nina', callee: '102', answered: true }),
  ]), RMAPS, {});
  assert.equal(rowFor(res, 'Anna'), undefined, 'the former employee gets nothing');
  const n = rowFor(res, 'Nina');
  assert.equal(n.dept, 'Sales');
  assert.deepEqual([n.ib_ext_answered, n.ib_ext_missed_free, n.ob_ext_total], [1, 1, 1]);
  assert.equal(rowFor(res, 'Bob').ib_ext_answered, 1, 'R4 is Bob\'s inbound call, not an outbound call of Nina\'s');
  const at = J(res.meta.attribution);
  assert.deepEqual([at.named, at.blankNamed, at.namedUnlisted, at.mismatch, at.blankUnconfirmed], [1, 1, 1, 0, 0]);
  assert.deepEqual(at.reassigned.map((m) => [m.ext, m.rosterName, m.legName, m.to, m.n]).sort(),
    [['101', 'Anna', '(no name)', 'Nina', 1], ['101', 'Anna', 'Nina', 'Nina', 1], ['150', '', 'Nina', 'Nina', 1]]);
  // Somebody on NO roster is still credited to no one.
  const r2 = compute(grid([
    row({ cid: 'S1', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230000', callee: '101', calleeName: 'Zed Nobody', answered: true }),
  ]), RMAPS, {});
  assert.equal(r2.rows.length, 0);
  assert.equal(r2.meta.attribution.mismatch, 1);
});

test('DCA-3: two people named on one extension leave its blank legs to no one; a queue extension never credits by name', function () {
  const res = compute(grid([
    row({ cid: 'T1', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05', caller: '+15551230000', callee: '101', calleeName: 'Nina', answered: true }),
    row({ cid: 'T2', start: D + '10:05:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05', caller: '+15551230001', callee: '101', calleeName: 'Bob', answered: true }),
    row({ cid: 'T3', start: D + '10:10:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551230002', callee: '101', calleeName: '', missed: true }),
    row({ cid: 'T4', start: D + '10:15:00', dir: 'Internal', talk: '0:01:00', callTime: '0:01:05', caller: '103', callerName: 'Nina', callee: '102', answered: true }),
  ]), RMAPS, {});
  assert.equal(res.meta.attribution.blankUnconfirmed, 1);
  assert.equal(rowFor(res, 'Nina').ib_ext_missed_free, 0);
  assert.equal(rowFor(res, 'Nina').ob_int_total, 0, 'the queue extension 103 is not Nina\'s line');
});

test('DCA-3: the Direct tab names the colleague the call was credited to, not the former employee the extension is listed under', function () {
  const res = compute(grid([
    row({ cid: 'U1', start: D + '10:00:00', dir: 'Internal', talk: '0:01:00', callTime: '0:01:05', caller: '102', callee: '101', calleeName: 'Nina', answered: true }),
  ]), RMAPS, { events: true });
  const bob = J(res.events).filter((e) => e.agent === 'Bob');
  assert.deepEqual(bob.map((e) => [e.direction, e.otherName, e.otherExt]), [['out', 'Nina', '101']]);
  const nina = J(res.events).filter((e) => e.agent === 'Nina');
  assert.deepEqual(nina.map((e) => [e.direction, e.otherName]), [['in', 'Bob']]);
});

test('DCA-4: a person whose name contains a feature word is a person; the roster decides', function () {
  assert.equal(h.call('dcPersonName_', 'Parker (Picasso) Roy'), 'Parker (Picasso) Roy');
  assert.equal(h.call('dcPersonName_', 'Hunter Smith'), 'Hunter Smith');
  assert.equal(h.call('dcPersonName_', 'Call Park'), '');
  assert.equal(h.call('dcPersonName_', 'Parked Call'), '');
  assert.equal(h.call('dcPersonName_', 'Hunt Group 2'), '');
  assert.equal(h.call('dcPersonName_', 'Main Menu'), '');
  // Parker named on his own extension: a match, so his unnamed legs are confirmed his.
  const res = compute(grid([
    row({ cid: 'P1', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05', caller: '+15551230000', callee: '204', calleeName: 'Parker (Picasso) Roy', answered: true }),
    row({ cid: 'P2', start: D + '10:05:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551230001', callee: '204', calleeName: '', missed: true }),
    // A roster name the feature words would catch is still a person.
    row({ cid: 'P3', start: D + '10:10:00', dir: 'Outgoing', talk: '0:01:00', callTime: '0:01:05', caller: '160', callerName: 'Ivr Patel', callee: '+15551230002' }),
  ]), RMAPS, {});
  const p = rowFor(res, 'Parker (Picasso) Roy');
  assert.deepEqual([p.ib_ext_answered, p.ib_ext_missed_free], [1, 1]);
  assert.equal(res.meta.attribution.blankUnconfirmed, 0);
  assert.equal(rowFor(res, 'Ivr Patel').ob_ext_total, 1);
});

test('DCA-5: a person on the Spanish AND CSR rosters is credited to their CSR row, however the extension resolves', function () {
  const res = compute(grid([
    row({ cid: 'C1', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05', caller: '+15551230000', callee: '304', calleeName: 'Camila', answered: true }),
    row({ cid: 'C2', start: D + '10:05:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551230001', callee: '304', calleeName: '', missed: true }),
  ]), RMAPS, {});
  const rows = J(res.rows).filter((r) => r.agent === 'Camila');
  assert.deepEqual(rows.map((r) => [r.dept, r.ib_ext_answered, r.ib_ext_missed_free]), [['CSR', 1, 1]]);
  assert.equal(rowFor(res, 'Nancy'), undefined);
  assert.equal(h.call('dcPreferCell_', { name: 'Zoe', dept: 'Spanish' }, RMAPS).dept, 'Spanish', 'no CSR cell: stays where it is');
});

test('DCA-3: dcBuildExtMaps_ indexes every roster cell by name, a cell with no extension too', function () {
  const cfg = {
    getLastRow: () => 3, getLastColumn: () => 8,
    getRange: function (r, c, nr, nc) {
      const g = [['', '', '', '', '', 'CSR', 'Sales', 'Spanish'], ['A_Q_CSR', '103', '', '', '', 'Anna, 101', 'Nina', 'Anna, 101'], ['', '', '', '', '', 'Bob, 102', '', '']];
      return { getValues: () => g.slice(r - 1, r - 1 + nr).map((row2) => row2.slice(c - 1, c - 1 + nc)) };
    },
  };
  const m = h.call('dcBuildExtMaps_', cfg);
  assert.deepEqual(J(m.nameCells), { Anna: [{ name: 'Anna', dept: 'CSR' }, { name: 'Anna', dept: 'Spanish' }],
    Nina: [{ name: 'Nina', dept: 'Sales' }], Bob: [{ name: 'Bob', dept: 'CSR' }] });
});

test('DCA-3: the diagnostic folds and logs the reassigned legs by extension, former name and who they went to', function () {
  const day = (iso, rows) => ({ iso: iso, grid: grid(rows) });
  const t = J(h.call('dcAttributionAcrossDays_', [
    day('2026-03-09', [
      row({ cid: 'V1', start: D + '10:00:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230000', callee: '101', calleeName: 'Nina', answered: true }),
      row({ cid: 'V2', start: D + '10:05:00', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:10', caller: '+15551230001', callee: '101', calleeName: 'Nina', answered: true }),
    ]),
  ], RMAPS));
  assert.equal(t.named, 2);
  assert.deepEqual(t.days.map((d) => [d.iso, d.named, d.mismatch]), [['2026-03-09', 2, 0]]);
  assert.deepEqual(t.reassigned.map((m) => [m.ext, m.rosterName, m.legName, m.to, m.n, m.samples]), [['101', 'Anna', 'Nina', 'Nina', 2, ['V1', 'V2']]]);
  assert.deepEqual(t.changes, [{ agent: 'Anna (CSR)', was: 2, now: 0 }, { agent: 'Nina (Sales)', was: 0, now: 2 }]);
  const lines = [];
  const real = h.ctx.dcLog_;
  h.ctx.dcLog_ = function () { lines.push(Array.prototype.slice.call(arguments).join(' | ')); };
  try { h.call('dcLogAttribution_', t); } finally { h.ctx.dcLog_ = real; }
  assert.match(lines.join('\n'), /REASSIGNED.*\| 2\n.*\| 101 \| Anna \| Nina \| Nina \| 2 \| V1, V2/);
});

// ── DID-0 (owner 2026-11-06): own direct number vs a main line ─────────────
function wideRow(o) {
  const r = row(o).concat(new Array(14).fill(''));
  r[16] = o.dialIn || '';
  r[36] = o.depts != null ? o.depts : '';
  return r;
}
function wideGrid(rows) { return [new Array(40).fill('')].concat(rows); }

test('DID-0: straight to the agent vs through a phone menu vs through a colleague, by dial-in number and by agent', function () {
  const g = [];
  // Anna's own number 2145550101: three calls ring her extension straight away.
  ['D1', 'D2', 'D3'].forEach((id, i) => g.push(wideRow({ cid: id, start: D + '10:0' + i + ':00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05',
    caller: '+1555123000' + i, callee: '101', calleeName: 'Anna', answered: true, dialIn: '2145550101', depts: 'CSR' })));
  // The main line 8005550100: a menu node first, then Anna's extension.
  ['M1', 'M2'].forEach((id, i) => {
    g.push(wideRow({ cid: id, start: D + '11:0' + i + ':00', dir: 'Incoming', callTime: '0:00:10', caller: '+1555222000' + i,
      callee: '2000', calleeName: 'Main Menu', dialIn: '8005550100', depts: 'N/A' }));
    g.push(wideRow({ cid: id + 'b', parent: id, start: D + '11:0' + i + ':12', dir: 'Incoming', talk: '0:02:00', callTime: '0:02:05',
      caller: '+1555222000' + i, callee: '101', calleeName: 'Anna', answered: true, dialIn: '8005550100', depts: 'CSR' }));
  });
  // Bob's number, then a forward to Anna: a colleague first.
  g.push(wideRow({ cid: 'T1', start: D + '12:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15553330000',
    callee: '102', calleeName: 'Bob', missed: true, dialIn: '2145550102', depts: 'CSR' }));
  g.push(wideRow({ cid: 'T1b', parent: 'T1', start: D + '12:00:25', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05',
    caller: '+15553330000', callee: '101', calleeName: 'Anna', answered: true, dialIn: '2145550102', depts: 'CSR' }));
  const t = J(h.call('dcDialInAcrossDays_', [{ iso: '2026-03-09', grid: wideGrid(g) }], MAPS));
  assert.deepEqual([t.total.calls, t.total.straight, t.total.menu, t.total.colleague], [7, 4, 2, 1]);
  const byNum = {};
  t.numbers.forEach((x) => { byNum[x.number] = x; });
  assert.deepEqual([byNum['2145550101'].verdict, byNum['2145550101'].owner], ['direct line', 'Anna']);
  assert.equal(byNum['8005550100'].verdict, 'main line');
  const anna = t.agents.find((a) => a.agent === 'Anna');
  assert.deepEqual([anna.calls, anna.ownLine, anna.otherStraight, anna.menu, anna.colleague], [6, 3, 0, 2, 1]);
  assert.deepEqual(anna.lines, ['2145550101']);
  assert.deepEqual(anna.samples.menu, ['M1', 'M2']);
  // Bob's line: he took one call straight (missed) -- under the 3-call bar, so "unclear", never guessed.
  assert.equal(byNum['2145550102'].verdict, 'unclear');
  assert.equal(t.days[0].noDeptColumn, false);
  assert.ok(!JSON.stringify(t).includes('5551230'), 'no caller number anywhere in the result');
});

test('DID-0: the log names the verdicts, prints whole numbers, never a caller number, and warns on a tab with no Departments column', function () {
  const lines = [];
  const real = h.ctx.dcLog_;
  h.ctx.dcLog_ = function () { lines.push(Array.prototype.slice.call(arguments).join(' | ')); };
  try {
    h.call('dcLogDialIn_', { days: [{ iso: '2026-03-09', total: 3, straight: 2, menu: 1, colleague: 0, noDialIn: 0, noDeptColumn: true }],
      total: { calls: 3, straight: 2, menu: 1, colleague: 0, noDialIn: 0 },
      numbers: [{ number: '2145550101', calls: 3, straight: 3, menu: 0, colleague: 0, agents: 1, top: 'Anna', topCalls: 3, verdict: 'direct line', owner: 'Anna', samples: ['D1'] }],
      agents: [{ agent: 'Anna', dept: 'CSR', calls: 3, ownLine: 3, otherStraight: 0, menu: 0, colleague: 0, noDialIn: 0, lines: ['2145550101'],
        samples: { ownLine: ['D1'], otherStraight: [], menu: [], colleague: [], noDialIn: [] } }] });
  } finally { h.ctx.dcLog_ = real; }
  const text = lines.join('\n');
  assert.match(text, /direct line \| of Anna|direct line of Anna/);
  assert.match(text, /WARNING: this tab has no Departments column/);
  assert.match(text, /their line\(s\): \| 2145550101|their line\(s\): 2145550101/);
  assert.ok(!/\d\.0\b/.test(text), 'no ".0" counts: ' + text);
});

// ── DID-1 (owner 2026-11-06): the capture stores how each outside call arrived ──
function didGrid_() {
  const g = [];
  g.push(wideRow({ cid: 'S1', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05',
    caller: '+15551230001', callee: '101', calleeName: 'Anna', answered: true, dialIn: '+1 (214) 555-0101', depts: 'CSR' }));
  g.push(wideRow({ cid: 'M1', start: D + '11:00:00', dir: 'Incoming', callTime: '0:00:10', caller: '+15552220001',
    callee: '2000', calleeName: 'Main Menu', dialIn: '8005550100', depts: 'N/A' }));
  g.push(wideRow({ cid: 'M1b', parent: 'M1', start: D + '11:00:12', dir: 'Incoming', callTime: '0:00:25', caller: '+15552220001',
    callee: '101', calleeName: 'Anna', missed: true, dialIn: '8005550100', depts: 'CSR' }));
  g.push(wideRow({ cid: 'T1', start: D + '12:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15553330000',
    callee: '102', calleeName: 'Bob', missed: true, dialIn: '2145550102', depts: 'CSR' }));
  g.push(wideRow({ cid: 'T1b', parent: 'T1', start: D + '12:00:25', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05',
    caller: '+15553330000', callee: '101', calleeName: 'Anna', answered: true, dialIn: '2145550102', depts: 'CSR' }));
  return wideGrid(g);
}

test('DID-1: each outside inbound direct call is read as straight / menu / colleague with its dial-in digits -- the DID-0 rule', function () {
  const gr = didGrid_();
  const res = compute(gr, MAPS, { events: true });
  const ann = J(h.call('dcDialInAnnotate_', gr, res.events, MAPS));
  assert.deepEqual(ann['S1|Anna'], { dialIn: '12145550101', via: 'straight' }, 'digits only -- the company number as dialed');
  assert.deepEqual(ann['M1|Anna'], { dialIn: '8005550100', via: 'menu' });
  assert.deepEqual(ann['T1|Anna'], { dialIn: '2145550102', via: 'colleague' });
  assert.deepEqual(ann['T1|Bob'], { dialIn: '2145550102', via: 'straight' });
  // Internal calls and outbound calls carry nothing.
  Object.keys(ann).forEach((k) => assert.ok(/^(S1|M1|T1)\|/.test(k), k));
  // The diagnostic reads the same annotation (one rule, two callers).
  const day = J(h.call('dcDialInForDay_', gr, MAPS));
  assert.deepEqual(day.filter((x) => x.agent === 'Anna').map((x) => [x.callId, x.how]).sort(),
    [['M1', 'menu'], ['S1', 'straight'], ['T1', 'colleague']]);
});

test('DID-1: a grid that stops short of the Departments column yields NO reading, never a guessed "menu"', function () {
  const narrow = grid([row({ cid: 'S1', start: D + '10:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05',
    caller: '+15551230001', callee: '101', calleeName: 'Anna', answered: true })]);
  const res = compute(narrow, MAPS, { events: true });
  assert.deepEqual(J(h.call('dcDialInAnnotate_', narrow, res.events, MAPS)), {});
});

test('DID-1: the build stores via + dial_in on direct_calls (idempotent columns), guarded so a defect never costs the day', function () {
  const e = { callId: 'S1', agent: 'Anna', dept: 'CSR', direction: 'in', side: 'ext', callStart: '10:00:00', ringSec: 5, talkSec: 60,
    outcome: 'answered', inWindow: true, otherName: null, otherExt: null, via: 'menu', dialIn: '8005550100' };
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'directCallMetrics.js'] });
  const t = hw.call('dcEventTuple_', '2026-03-09', e, 'hash');
  assert.ok(/'menu'|\$nq\$menu\$nq\$/.test(t) && t.indexOf('8005550100') !== -1, t);
  const bare = hw.call('dcEventTuple_', '2026-03-09', Object.assign({}, e, { via: undefined, dialIn: undefined }), 'hash');
  assert.match(bare, /NULL,NULL,NULL\)$/, 'a call with no reading stores NULLs (via, dial_in; busy_with since ADT-2)');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'directCallMetrics.js'), 'utf8');
  assert.match(src, /ALTER TABLE direct_calls ADD COLUMN IF NOT EXISTS via text/);
  assert.match(src, /ALTER TABLE direct_calls ADD COLUMN IF NOT EXISTS dial_in text/);
  assert.match(src, /other_name, other_ext, other_hash, via, dial_in, busy_with\) VALUES /);
  // FO-261-19: the build's compute (annotation included) lives in
  // dcComputeDayFromRaw_, which the build calls before it writes.
  const c = src.indexOf('function dcComputeDayFromRaw_');
  const core = src.slice(c, src.indexOf('\nfunction ', c + 10));
  const b = src.indexOf('function buildDirectCallFromRaw_');
  const body = src.slice(b, src.indexOf('\nfunction ', b + 10));
  // CAP-6: the build hands the annotator its own per-leg resolver (4th argument).
  assert.match(core, /try \{\s*const ann = dcDialInAnnotate_\(dayRows, result\.events \|\| \[\], maps, result\.resolveLeg\);[^\n]*\n[\s\S]{0,300}\} catch \(eVia\)/,
    'the reading is wrapped, inside the build\'s compute, on the same day rows');
  assert.ok(body.indexOf('dcComputeDayFromRaw_(') >= 0 && body.indexOf('dcComputeDayFromRaw_(') < body.indexOf('writeDirectCallRowsToNeon_('),
    'annotated before the write');
});

// ── ADT-2 (owner 2026-11-06): a ring missed while on another call names who that call was with ──
test('ADT-2: a missed_busy ring carries who the blocking call was with -- a colleague by name, an outside party in words, never a number', function () {
  const res = compute(grid([
    // Anna dials an outside number, 10:00-10:05.
    row({ cid: 'O1', start: D + '10:00:00', dir: 'Outgoing', talk: '0:05:00', callTime: '0:05:00', caller: '101', callee: '+15559990000', answered: true }),
    // Bob rings Anna at 10:02 -- she is busy on O1.
    row({ cid: 'I1', start: D + '10:02:00', dir: 'Internal', callTime: '0:00:20', caller: '102', callee: '101', missed: true }),
    // Anna on a call with Bob, 11:00-11:05.
    row({ cid: 'C1', start: D + '11:00:00', dir: 'Internal', talk: '0:05:00', callTime: '0:05:00', caller: '102', callee: '101', answered: true }),
    // An outside caller rings Anna at 11:02 -- busy with Bob.
    row({ cid: 'E1', start: D + '11:02:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15551112222', callee: '101', calleeName: 'Anna', missed: true }),
    // An outside caller rings Anna at 12:00 -- she is free.
    row({ cid: 'E2', start: D + '12:00:00', dir: 'Incoming', callTime: '0:00:20', caller: '+15553334444', callee: '101', calleeName: 'Anna', missed: true }),
  ]), MAPS, { events: true });
  const anna = J(res.events).filter((e) => e.agent === 'Anna' && e.direction === 'in');
  const by = {};
  anna.forEach((e) => { by[e.callId] = e; });
  assert.deepEqual([by.I1.outcome, by.I1.busyWith], ['missed_busy', 'an outside number'], 'she had dialed out');
  assert.deepEqual([by.E1.outcome, by.E1.busyWith], ['missed_busy', 'Bob'], 'a colleague by roster name');
  assert.deepEqual([by.E2.outcome, by.E2.busyWith], ['missed_free', null], 'free: nothing named');
  assert.ok(!JSON.stringify(anna.map((e) => e.busyWith)).match(/\d{7,}/), 'never a number');
  // The counts are unchanged by the label.
  const annaRow = res.rows.find((r) => r.agent === 'Anna');
  assert.equal(annaRow.ib_int_missed_busy + annaRow.ib_ext_missed_busy, 2);
});

test('ADT-2: the busy-with label -- colleague, queue call, outside number / caller by side, else "another call"', function () {
  const ex = new Set(['QueueBot']);
  assert.equal(h.call('dcBusyWithLabel_', 'caller', { name: 'Bob' }, '102', false, ex), 'Bob');
  assert.equal(h.call('dcBusyWithLabel_', 'callee', { name: 'QueueBot' }, '103', true, ex), 'a queue call', 'an excluded pseudo-agent is never named');
  assert.equal(h.call('dcBusyWithLabel_', 'callee', null, '+15551112222', true, ex), 'a queue call');
  assert.equal(h.call('dcBusyWithLabel_', 'caller', null, '+15551112222', false, ex), 'an outside number');
  assert.equal(h.call('dcBusyWithLabel_', 'callee', null, '+15551112222', false, ex), 'an outside caller');
  assert.equal(h.call('dcBusyWithLabel_', 'callee', null, '455', false, ex), 'another call');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'directCallMetrics.js'), 'utf8');
  assert.match(src, /ALTER TABLE direct_calls ADD COLUMN IF NOT EXISTS busy_with text/);
});

// ── DID-5 (owner 2026-12-16): a hand-over's col Q is the outside party's own number ──
test('DID-5: an outside call an employee placed and handed to a colleague reads via=colleague with NO dial-in', function () {
  // The owner's call 1796368772296: leg 1 an employee (ext 150, not rostered)
  // calls out, col Q N/A; the hand-over leg has the outside party as CALLER,
  // a roster agent as callee, and the outside party's OWN number in col Q.
  const g = [
    wideRow({ cid: 'H1', start: D + '10:00:00', dir: 'Outgoing', talk: '0:02:00', callTime: '0:02:05',
      caller: '150', callee: '+19039167672', answered: true, dialIn: 'N/A', depts: 'Sales' }),
    wideRow({ cid: 'H1c', parent: 'H1', start: D + '10:02:10', dir: 'Incoming', talk: '0:03:00', callTime: '0:03:05',
      caller: '+19039167672', callee: '101', calleeName: 'Anna', answered: true, dialIn: '9039167672', depts: 'CSR' }),
    // Extension-length col Q on an ordinary call: no dial-in, the route stays straight.
    wideRow({ cid: 'X1', start: D + '11:00:00', dir: 'Incoming', talk: '0:01:00', callTime: '0:01:05',
      caller: '+15551230009', callee: '101', calleeName: 'Anna', answered: true, dialIn: '248', depts: 'CSR' }),
  ];
  const gr = wideGrid(g);
  const res = compute(gr, MAPS, { events: true });
  const ann = J(h.call('dcDialInAnnotate_', gr, res.events, MAPS));
  assert.ok(ann['H1|Anna'], 'the hand-over is one of Anna\'s outside direct calls: ' + JSON.stringify(ann));
  assert.deepEqual(ann['H1|Anna'], { dialIn: '', via: 'colleague' });
  assert.deepEqual(ann['X1|Anna'], { dialIn: '', via: 'straight' });
  assert.ok(!JSON.stringify(ann).includes('9039167672'), 'the outside party\'s number is never a dial-in');
  // The DID-1 fixture reads exactly as before.
  const d1 = J(h.call('dcDialInAnnotate_', didGrid_(), compute(didGrid_(), MAPS, { events: true }).events, MAPS));
  assert.deepEqual(d1['S1|Anna'], { dialIn: '12145550101', via: 'straight' });
  assert.deepEqual(d1['M1|Anna'], { dialIn: '8005550100', via: 'menu' });
  assert.deepEqual(d1['T1|Anna'], { dialIn: '2145550102', via: 'colleague' });
});

test('DID-5: the hand-over repair matches stored hashes in both capture forms, never hashes an extension', function () {
  const tri = J(h.call('dcHandOverTriples_', ['9039167672', '19039167672', '248', '12x'], function (x) { return 'H(' + x + ')'; }));
  assert.deepEqual(tri, [
    ['9039167672', 'H(+9039167672)', 'H(+19039167672)'],
    // CNH-2: eleven digits are also tested without their country code (the
    // caller cell and col Q do not always agree on it).
    ['19039167672', 'H(+19039167672)', 'H(+9039167672)'],
  ]);
  // An 11-digit value that does not start with 1 has no second form.
  assert.deepEqual(J(h.call('dcHandOverTriples_', ['44123456789'], function (x) { return 'H(' + x + ')'; })),
    [['44123456789', 'H(+44123456789)', '']]);
});

function handOverConn_(log, distinct) {
  return {
    setAutoCommit: function () {},
    close: function () { log.closed = true; },
    prepareStatement: function (q) {
      const binds = [];
      return {
        setQueryTimeout: queryTimeout(function (s) { log.timeouts.push(s); }),
        setString: function (i, v) { binds[i - 1] = v; },
        executeQuery: function () {
          let rows = [];
          const which = /(?:FROM|UPDATE) direct_calls/.test(q) ? 'direct' : 'inbound';
          if (/^SELECT DISTINCT/.test(q)) rows = distinct[which].map((v) => [v]);
          // CNH-2: which values matched a hand-over, and the rows with no party hash by value.
          else if (/^SELECT v\.d FROM/.test(q)) { log.party.push({ q: q, binds: binds.slice() }); rows = ((distinct.party || {})[which] || []).map((v) => [v]); }
          else if (/ IS NULL AND .* GROUP BY 1$/.test(q)) {
            log.nulls.push(q);
            const m = (distinct.nulls || {})[which] || {};
            rows = Object.keys(m).map((k) => [k, String(m[k])]);
          }
          else if (/count\(\*\)/.test(q)) { log.counts.push({ q: q, binds: binds.slice() }); rows = [['2']]; }
          let i = -1;
          return { next: function () { i++; return i < rows.length; }, getString: function (n) { return rows[i][n - 1]; }, close: function () {} };
        },
        executeUpdate: function () { log.updates.push({ q: q, binds: binds.slice() }); return 4; },
        close: function () {},
      };
    },
  };
}

function runHandOver_(fn, distinct) {
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'directCallMetrics.js'] });
  hw.state.props.HMAC_SECRET = 'sekret';
  const log = { updates: [], counts: [], timeouts: [], party: [], nulls: [] };
  const lines = [];
  hw.ctx.getReachableNeonConn_ = function () { return handOverConn_(log, distinct); };
  hw.ctx.dcLog_ = function () { lines.push(Array.prototype.slice.call(arguments).join(' | ')); };
  const out = J(hw.call(fn));
  const hash = (x) => hw.call('cdrHashPhone_', x, 'sekret');
  return { out, log, lines, hash, props: hw.state.props };
}

test('DID-5: previewDialInHandOvers changes nothing, counts per table, and logs no number', function () {
  const r = runHandOver_('previewDialInHandOvers', { direct: ['9039167672', '12145550101'], inbound: ['19722281820'] });
  assert.equal(r.log.updates.length, 0, 'a preview never writes');
  assert.deepEqual(r.out.tables.map((t) => [t.table, t.handOvers, t.shortDialIns, t.distinctChecked]),
    [['direct_calls', 2, 2, 2], ['inbound_calls', 2, 2, 1]]);
  // The match is on the row's OWN party hash, in both capture forms.
  const c = r.log.counts[0];
  assert.match(c.q, /FROM direct_calls t, \(VALUES \(\?, \?, \?\), \(\?, \?, \?\)\) v\(d, h1, h2\) WHERE t\.dial_in = v\.d AND t\.other_hash IN \(v\.h1, v\.h2\) AND t\.direction = 'in' AND t\.side = 'ext'/);
  assert.deepEqual(c.binds.slice(0, 3), ['9039167672', r.hash('+9039167672'), r.hash('+19039167672')]);
  assert.ok(r.log.timeouts.length && r.log.timeouts.every((s) => s === 30), 'every statement is bounded at the platform maximum');
  assert.equal(r.log.closed, true);
  const text = r.lines.join('\n');
  assert.ok(!/9039167672|2145550101|9722281820/.test(text), 'no number in the log: ' + text);
  assert.match(text, /Back up now/);
});

test('DID-5: repairDialInHandOvers sets via=colleague and clears the number on direct_calls, clears it on inbound_calls, and bumps updated_at', function () {
  const r = runHandOver_('repairDialInHandOvers', { direct: ['9039167672'], inbound: ['9039167672'] });
  const qs = r.log.updates.map((u) => u.q);
  assert.equal(qs.length, 4);
  assert.match(qs[0], /^UPDATE direct_calls t SET via = 'colleague', dial_in = NULL, updated_at = now\(\) FROM \(VALUES \(\?, \?, \?\)\) v\(d, h1, h2\) WHERE t\.dial_in = v\.d AND t\.other_hash IN/);
  assert.match(qs[1], /^UPDATE direct_calls t SET dial_in = NULL, updated_at = now\(\) WHERE t\.dial_in IS NOT NULL AND length\(t\.dial_in\) < 10$/);
  assert.match(qs[2], /^UPDATE inbound_calls t SET dial_in_number = NULL, updated_at = now\(\) FROM \(VALUES .*WHERE t\.dial_in_number = v\.d AND t\.caller_hash IN \(v\.h1, v\.h2\) AND TRUE$/);
  assert.match(qs[3], /^UPDATE inbound_calls t SET dial_in_number = NULL, updated_at = now\(\) WHERE t\.dial_in_number IS NOT NULL AND length\(t\.dial_in_number\) < 10$/);
  assert.deepEqual(r.out.tables.map((t) => [t.handOvers, t.shortDialIns]), [[4, 4], [4, 4]]);
  qs.forEach((q) => assert.ok(!q.includes('?') || /VALUES/.test(q), 'only the VALUES list is bound: ' + q));
});

// ── CNH-2 (cycle 262 Batch 2, scan F3): rows with no stored hash, and a record of the run ──
// direct: 9039167672 matches a hand-over (party); 12145550101 is a real line
// with hashed rows. Rows with NO party hash hold three values: the real line
// (proven by its hashed rows), the hand-over number (its hashed rows prove
// nothing -- they ARE the hand-over) and a value seen on no hashed row.
const UNPROVEN_FIX = {
  direct: ['9039167672', '12145550101'], inbound: ['19722281820'],
  party: { direct: ['9039167672'], inbound: [] },
  nulls: { direct: { '12145550101': 5, '9039167672': 1, '3105550000': 2 }, inbound: { '19722281820': 4 } },
};

test('CNH-2: which dial-ins on hash-less rows nothing proves are a company line (pure)', function () {
  const u = J(h.call('dcUnprovenDialIns_', { '12145550101': 5, '9039167672': 1, '3105550000': 2 },
    ['9039167672', '12145550101'], ['9039167672']));
  assert.deepEqual(u, { values: ['3105550000', '9039167672'], rows: 3 });
  assert.deepEqual(J(h.call('dcUnprovenDialIns_', {}, ['1'], [])), { values: [], rows: 0 });
  assert.deepEqual(J(h.call('dcUnprovenDialIns_', { '5': 2 }, [], [])), { values: ['5'], rows: 2 }, 'never on a hashed row: unproven');
});

test('CNH-2: the preview counts the hash-less rows it cannot check, writes nothing and records nothing', function () {
  const r = runHandOver_('previewDialInHandOvers', UNPROVEN_FIX);
  assert.equal(r.log.updates.length, 0);
  assert.deepEqual(r.out.tables.map((t) => [t.table, t.unproven, t.unprovenCleared]), [['direct_calls', 3, 0], ['inbound_calls', 0, 0]]);
  assert.match(r.log.nulls[0], /^SELECT dial_in, count\(\*\)::text FROM direct_calls WHERE dial_in IS NOT NULL AND length\(dial_in\) >= 10 AND other_hash IS NULL AND direction = 'in' AND side = 'ext' GROUP BY 1$/);
  // The matched values are read with the SAME proof the repair applies.
  assert.match(r.log.party[0].q, /^SELECT v\.d FROM \(VALUES .*\) v\(d, h1, h2\) WHERE EXISTS \(SELECT 1 FROM direct_calls t WHERE t\.dial_in = v\.d AND t\.other_hash IN \(v\.h1, v\.h2\) AND t\.direction = 'in' AND t\.side = 'ext'\)$/);
  const text = r.lines.join('\n');
  assert.match(text, /store NO party hash and a dial-in nothing else proves is a company line[^\n]*\| previewDialInHandOvers \| direct_calls \| 3\n/);
  assert.ok(!/9039167672|2145550101|3105550000|9722281820/.test(text), 'counts only: ' + text);
  assert.equal(r.props.DIALIN_REPAIR_LAST, undefined, 'a preview is not a repair');
});

test('CNH-2: repairDialInHandOvers leaves the hash-less rows and RECORDS the run -- counts, never a number', function () {
  const r = runHandOver_('repairDialInHandOvers', UNPROVEN_FIX);
  assert.equal(r.log.updates.length, 4, 'the hand-over and extension updates only');
  assert.ok(r.log.updates.every((u) => !/IS NULL AND/.test(u.q)), 'no hash-less row is touched');
  assert.match(r.props.DIALIN_REPAIR_LAST, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(r.props.DIALIN_REPAIR_LAST_RESULT,
    'OK: direct_calls: 4 hand-over, 4 extension-length, 3 unproven left; inbound_calls: 4 hand-over, 4 extension-length, 0 unproven left');
  assert.ok(!/\d{7,}/.test(r.props.DIALIN_REPAIR_LAST_RESULT));
  assert.match(r.lines.join('\n'), /repairUnprovenDialIns\(\) clears them \(Operator State #104 says what that costs\)/);
});

test('CNH-2: repairUnprovenDialIns clears the dial-in on exactly those rows -- hash-less, that value, the same scope', function () {
  const r = runHandOver_('repairUnprovenDialIns', UNPROVEN_FIX);
  const un = r.log.updates.filter((u) => /IS NULL AND/.test(u.q));
  assert.equal(un.length, 1, 'direct_calls has unproven rows; inbound_calls has none');
  assert.equal(un[0].q, "UPDATE direct_calls t SET dial_in = NULL, updated_at = now() FROM (VALUES (?), (?)) v(d) "
    + "WHERE t.dial_in = v.d AND t.other_hash IS NULL AND t.direction = 'in' AND t.side = 'ext'");
  assert.deepEqual(un[0].binds, ['3105550000', '9039167672']);
  assert.ok(!/via =/.test(un[0].q), 'via is left alone: a call with no dial-in reads unsplit, not "via a colleague"');
  assert.equal(r.log.updates.length, 5, 'and it is the full repair too');
  assert.deepEqual(r.out.tables.map((t) => t.unprovenCleared), [4, 0]);
  assert.match(r.props.DIALIN_REPAIR_LAST_RESULT, /^OK: direct_calls: 4 hand-over, 4 extension-length, 4 unproven cleared; inbound_calls: .* 0 unproven cleared$/);
});

test('CNH-2: an applying run that fails records the failure; a preview that fails records nothing', function () {
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'directCallMetrics.js'] });
  hw.state.props.HMAC_SECRET = 'sekret';
  hw.ctx.getReachableNeonConn_ = function () { return null; };
  assert.throws(() => hw.call('previewDialInHandOvers'), /Neon unreachable/);
  assert.equal(hw.state.props.DIALIN_REPAIR_LAST_RESULT, undefined);
  assert.throws(() => hw.call('repairDialInHandOvers'), /Neon unreachable/);
  assert.match(hw.state.props.DIALIN_REPAIR_LAST_RESULT, /^FAILED: repairDialInHandOvers: Neon unreachable/);
  assert.match(hw.state.props.DIALIN_REPAIR_LAST, /^\d{4}-/);
  // A run cut short says so, in the prefix the Health classifiers already read.
  assert.match(hw.call('dcHandOverResult_', { stoppedAtBudget: true, tables: [{ table: 'direct_calls', handOvers: 1, shortDialIns: 0, unproven: 0 }] }),
    /^PARTIAL: stopped at the time budget -- run it again\. direct_calls: 1 hand-over/);
});

test('DID-5: the repair refuses to run without HMAC_SECRET (it could not match a stored hash)', function () {
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'directCallMetrics.js'] });
  delete hw.state.props.HMAC_SECRET;
  hw.ctx.getReachableNeonConn_ = function () { throw new Error('should not connect'); };
  assert.throws(() => hw.call('previewDialInHandOvers'), /HMAC_SECRET is not set/);
});
