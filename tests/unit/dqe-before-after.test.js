'use strict';

// FO-261-15 (owner 2026-12-03): the re-import backfill's per-date BEFORE /
// AFTER report. The bulk rebuild writes `DQE Historical Data` with skipNeon,
// so until backfillDQEHistoryUpsert() runs, Neon still holds each date's old
// figures; compareDqeBeforeAfter_ (NeonRead.gs) compares the rebuilt sheet
// (after) with Neon (before). Pinned here: the pure per-date comparison
// (department totals, added / dropped agents, the largest changes, sentinels,
// duplicates, new / gone dates), the window and reachability refusals, the
// log's "run it BEFORE the upsert" line, and that nothing is written.
// FO-261-16 adds the Direct twin (DirectCallReport.gs::compareDirectBeforeAfter_,
// before backfillDirectCallToNeon) at the bottom.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');

const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Data.gs', 'Auth.gs', 'NeonRead.gs'] });
const J = function (x) { return JSON.parse(JSON.stringify(x)); };

function row(date, agent, rung, answered, missed, ttt) {
  return { dateIso: date, agent: agent, totalRung: rung, totalAnswered: answered, totalMissed: missed, tttSec: ttt || 0 };
}
const ROSTER = { Anna: ['CSR'], Bob: ['CSR'], Cara: ['Sales'], Dan: ['CSR', 'Sales'] };

test('the per-date comparison: department totals, added / dropped agents, the largest change first', function () {
  const before = [row('2026-11-03', 'Anna', 40, 36, 4, 3600), row('2026-11-03', 'Bob', 20, 20, 0, 1200),
                  row('2026-11-03', 'Dan', 10, 9, 1, 600)];
  const after = [row('2026-11-03', 'Anna', 44, 39, 5, 3900), row('2026-11-03', 'Cara', 12, 12, 0, 700),
                 row('2026-11-03', 'Dan', 10, 9, 1, 600)];
  const out = J(h.call('dqeBeforeAfterByDate_', before, after, ROSTER, 5));
  assert.equal(out.length, 1);
  const d = out[0];
  assert.equal(d.status, 'changed');
  assert.deepEqual(d.added, ['Cara']);
  assert.deepEqual(d.dropped, ['Bob']);
  const csr = d.depts.filter(function (x) { return x.dept === 'CSR'; })[0];
  assert.deepEqual([csr.before.rung, csr.after.rung, csr.before.rows, csr.after.rows], [70, 54, 3, 2]);
  const sales = d.depts.filter(function (x) { return x.dept === 'Sales'; })[0];
  assert.deepEqual([sales.before.rung, sales.after.rung], [10, 22], 'Dan counts in both of his departments');
  assert.deepEqual(d.top.map(function (c) { return c.agent; }), ['Bob', 'Cara', 'Anna'],
    'ranked by the size of the count change; an unchanged agent is not listed');
  assert.deepEqual(d.top[2].d, { rung: 4, answered: 3, missed: 1, talkSec: 300 });
});

test('identical dates read "same"; one-sided dates read "new" / "gone"; sentinels and duplicates are named', function () {
  const before = [row('2026-11-03', 'Anna', 40, 36, 4), row('2026-11-04', 'Anna', 5, 5, 0),
                  row('2026-11-05', 'A_Q_CSR', 0, 0, 0)];
  const after = [row('2026-11-03', 'Anna', 40, 36, 4), row('2026-11-05', 'A_Q_CSR', 0, 0, 0),
                 row('2026-11-05', 'A_Q_Sales', 0, 0, 0), row('2026-11-05', 'Zed', 3, 2, 1),
                 row('2026-11-05', 'Zed', 1, 1, 0), row('2026-11-06', 'Anna', 7, 7, 0)];
  const out = J(h.call('dqeBeforeAfterByDate_', before, after, ROSTER, 5));
  const by = {};
  out.forEach(function (x) { by[x.date] = x; });
  assert.equal(by['2026-11-03'].status, 'same');
  assert.equal(by['2026-11-04'].status, 'gone');
  assert.equal(by['2026-11-06'].status, 'new');
  const d5 = by['2026-11-05'];
  assert.equal(d5.status, 'changed');
  assert.deepEqual([d5.sentinelsBefore, d5.sentinelsAfter], [1, 2], 'queue rows are counted, never as agents');
  assert.deepEqual(d5.added, ['Zed']);
  assert.deepEqual(d5.duplicates, ['Zed']);
  assert.deepEqual(d5.top[0].d, { rung: 4, answered: 3, missed: 1, talkSec: 0 }, 'a duplicate sums, as the sheet readers sum it');
  assert.deepEqual(d5.depts.map(function (x) { return x.dept; }), ['(on no roster)']);
});

function runReport(props, sheetRows, neonRows, opts) {
  opts = opts || {};
  const lines = [], numberArgs = [];
  const real = { Logger: h.ctx.Logger, s: h.ctx.sheetFetchDqeRows_, n: h.ctx.neonFetchDqeRows_, r: h.ctx.buildDeptsByAgent_ };
  Object.keys(h.state.props).forEach(function (k) { delete h.state.props[k]; });
  Object.assign(h.state.props, props);
  const propsBefore = JSON.stringify(h.state.props);
  h.ctx.Logger = { log: function () {
    const a = Array.prototype.slice.call(arguments);
    let i = 1;
    // FO-261-20: Apps Script formats a NUMBER in a %s slot as a Java Double
    // ("609.0"), so the report must hand the logger strings only.
    a.slice(1).forEach(function (v) { if (typeof v === 'number') numberArgs.push(a[0]); });
    lines.push(String(a[0]).replace(/%s/g, function () { return String(a[i++]); }));
  } };
  h.ctx.sheetFetchDqeRows_ = function () { return sheetRows.slice(); };
  h.ctx.neonFetchDqeRows_ = function () {
    const r = neonRows.slice();
    if (!opts.unreachable) r._neonReachable = true;
    return r;
  };
  h.ctx.buildDeptsByAgent_ = function () { return ROSTER; };
  let out;
  try { out = J(h.call('compareDqeBeforeAfter_')); }
  finally {
    h.ctx.Logger = real.Logger; h.ctx.sheetFetchDqeRows_ = real.s;
    h.ctx.neonFetchDqeRows_ = real.n; h.ctx.buildDeptsByAgent_ = real.r;
  }
  assert.equal(JSON.stringify(h.state.props), propsBefore, 'read-only: no property written or cleared');
  assert.deepEqual(numberArgs, [], 'FO-261-20: a number reached the logger (Apps Script prints it as "609.0")');
  return { out: out, log: lines.join('\n') };
}

test('the report logs each changed date\'s department lines and says to run it BEFORE the upsert', function () {
  const r = runReport({ DQE_BEFORE_AFTER_FROM: '2026-11-03', DQE_BEFORE_AFTER_TO: '2026-11-04' },
    [row('2026-11-03', 'Anna', 44, 39, 5, 3900), row('2026-11-04', 'Bob', 9, 9, 0)],
    [row('2026-11-03', 'Anna', 40, 36, 4, 3600), row('2026-11-04', 'Bob', 9, 9, 0)]);
  assert.equal(r.out.ok, true);
  assert.deepEqual([r.out.changed, r.out.same, r.out.newDates, r.out.goneDates], [1, 1, 0, 0]);
  assert.match(r.log, /BEFORE\s+backfillDQEHistoryUpsert\(\)/);
  assert.match(r.log, /2026-11-03  CHANGED: rows 1 -> 1/);
  assert.match(r.log, /CSR: rung 40 -> 44 \(\+4\) \| answered 36 -> 39 \(\+3\) \| missed 4 -> 5 \(\+1\) \| talk 1:00:00 -> 1:05:00 \(\+0:05:00\) \| answer rate 90\.0% -> 88\.6% \(-1\.4 pts\)/);
  assert.match(r.log, /Anna \(CSR\): rung \+4, answered \+3, missed \+1, talk \+0:05:00/);
  assert.match(r.log, /2026-11-04  no change/);
});

test('every date unchanged warns that the upsert may already have run', function () {
  const r = runReport({ DQE_BEFORE_AFTER_FROM: '2026-11-03', DQE_BEFORE_AFTER_TO: '2026-11-03' },
    [row('2026-11-03', 'Anna', 40, 36, 4)], [row('2026-11-03', 'Anna', 40, 36, 4)]);
  assert.match(r.log, /ALREADY run over these dates/);
});

test('refusals: no window, a window over a batch, Neon unreachable -- each says why and concludes nothing', function () {
  let r = runReport({}, [], []);
  assert.equal(r.out.ok, false);
  assert.match(r.out.error, /missing or invalid/);
  r = runReport({ DQE_BEFORE_AFTER_FROM: '2026-10-01', DQE_BEFORE_AFTER_TO: '2026-11-15' }, [], []);
  assert.match(r.out.error, /over 31 days/);
  r = runReport({ DQE_BEFORE_AFTER_FROM: '2026-11-03', DQE_BEFORE_AFTER_TO: '2026-11-03' },
    [row('2026-11-03', 'Anna', 1, 1, 0)], [], { unreachable: true });
  assert.match(r.out.error, /Neon unreachable/);
  assert.equal(r.out.dates.length, 0);
});

test('the editor wrapper is admin-gated', function () {
  h.state.userEmail = 'manager@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  assert.throws(function () { h.call('runDqeBeforeAfterReport'); });
});

// ── FO-261-16: the Direct twin. AFTER = the rebuilt `Direct Call History`
// sheet (directCallSheetRows_), BEFORE = Neon direct_call_history, compared
// per (agent, department) row before backfillDirectCallToNeon().
const hd = loadGas({ files: ['Config.gs', 'Util.gs', 'Data.gs', 'Auth.gs', 'NeonRead.gs', 'NeonCoverage.gs', 'DirectCallReport.gs'] });
const DC_FIELDS = ['ibIntAnswered', 'ibIntMissedFree', 'ibIntMissedBusy', 'ibIntTalkSec',
  'ibExtAnswered', 'ibExtMissedFree', 'ibExtMissedBusy', 'ibExtTalkSec',
  'obIntTotal', 'obIntConnected', 'obIntTalkSec', 'obExtTotal', 'obExtConnected', 'obExtTalkSec'];
function dcRow(date, dept, agent, over) {
  const r = { date: date, dept: dept, agent: agent };
  DC_FIELDS.forEach(function (f) { r[f] = 0; });
  return Object.assign(r, over || {});
}

test('Direct: per-date comparison -- department figures, added / dropped agent rows, ranked changes, busy apart', function () {
  const before = [dcRow('2026-11-03', 'CSR', 'Anna', { ibExtAnswered: 5, ibExtMissedFree: 1, ibExtTalkSec: 600 }),
                  dcRow('2026-11-03', 'CSR', 'Bob', { obIntTotal: 2 }),
                  dcRow('2026-11-03', 'Sales', 'Dan', { ibIntAnswered: 1 })];
  const after = [dcRow('2026-11-03', 'CSR', 'Anna', { ibExtAnswered: 7, ibExtMissedFree: 1, ibExtMissedBusy: 2, ibExtTalkSec: 720 }),
                 dcRow('2026-11-03', 'CSR', 'Dan', { ibIntAnswered: 1 }),
                 dcRow('2026-11-03', 'Sales', 'Dan', { ibIntAnswered: 1 })];
  const d = J(hd.call('dcBeforeAfterByDate_', before, after, 5))[0];
  assert.equal(d.status, 'changed');
  assert.deepEqual(d.added, ['Dan (CSR)'], 'an agent row is (agent, department), B-1');
  assert.deepEqual(d.dropped, ['Bob (CSR)']);
  const csr = d.depts.filter(function (x) { return x.dept === 'CSR'; })[0];
  assert.deepEqual([csr.before.answered, csr.after.answered, csr.after.missedBusy, csr.before.obColleague], [5, 8, 2, 2]);
  assert.deepEqual(d.top.map(function (c) { return c.key; }), ['Anna (CSR)', 'Bob (CSR)', 'Dan (CSR)']);
  assert.deepEqual(d.top[0].d, { answered: 2, missedFree: 0, missedBusy: 2, talkSec: 120, obColleague: 0, obOutside: 0 });
  const line = hd.call('dcBaDeptLine_', csr);
  assert.match(line, /^CSR: answered 5 -> 8 \(\+3\) \| missed 1 -> 1 \| missed while busy 0 -> 2 \(\+2\) \| talk 0:10:00 -> 0:12:00 \(\+0:02:00\) \| answer rate 83\.3% -> 88\.9%/,
    'the answer rate leaves busy misses out, as the Direct Calls report does');
});

test('Direct: a change in a column the headline does not show still reads "changed"; identical reads "same"', function () {
  const b = [dcRow('2026-11-03', 'CSR', 'Anna', { obIntConnected: 1 }), dcRow('2026-11-04', 'CSR', 'Anna', { ibIntAnswered: 3 })];
  const a = [dcRow('2026-11-03', 'CSR', 'Anna', { obIntConnected: 2 }), dcRow('2026-11-04', 'CSR', 'Anna', { ibIntAnswered: 3 }),
             dcRow('2026-11-05', 'CSR', 'Anna', { ibIntAnswered: 1 })];
  const out = J(hd.call('dcBeforeAfterByDate_', b, a, 5));
  assert.deepEqual(out.map(function (x) { return x.status; }), ['changed', 'same', 'new']);
});

function runDirect(props, sheetRows, neonRows) {
  const lines = [], numberArgs = [];
  const real = { Logger: hd.ctx.Logger, s: hd.ctx.directCallSheetRows_, n: hd.ctx.dcNeonHistoryRows_ };
  Object.keys(hd.state.props).forEach(function (k) { delete hd.state.props[k]; });
  Object.assign(hd.state.props, props);
  const propsBefore = JSON.stringify(hd.state.props);
  hd.ctx.Logger = { log: function () {
    const a = Array.prototype.slice.call(arguments);
    let i = 1;
    // FO-261-20: Apps Script formats a NUMBER in a %s slot as a Java Double
    // ("609.0"), so the report must hand the logger strings only.
    a.slice(1).forEach(function (v) { if (typeof v === 'number') numberArgs.push(a[0]); });
    lines.push(String(a[0]).replace(/%s/g, function () { return String(a[i++]); }));
  } };
  hd.ctx.directCallSheetRows_ = function () { return sheetRows ? { rows: sheetRows.slice() } : null; };
  hd.ctx.dcNeonHistoryRows_ = function () { return neonRows ? neonRows.slice() : null; };
  let out;
  try { out = J(hd.call('compareDirectBeforeAfter_')); }
  finally { hd.ctx.Logger = real.Logger; hd.ctx.directCallSheetRows_ = real.s; hd.ctx.dcNeonHistoryRows_ = real.n; }
  assert.equal(JSON.stringify(hd.state.props), propsBefore, 'read-only: no property written or cleared');
  assert.deepEqual(numberArgs, [], 'FO-261-20: a number reached the logger (Apps Script prints it as "609.0")');
  return { out: out, log: lines.join('\n') };
}

test('Direct: the report logs changed dates and says to run it BEFORE backfillDirectCallToNeon()', function () {
  const r = runDirect({ DIRECT_BEFORE_AFTER_FROM: '2026-11-03', DIRECT_BEFORE_AFTER_TO: '2026-11-03' },
    [dcRow('2026-11-03', 'CSR', 'Anna', { ibExtAnswered: 7 })], [dcRow('2026-11-03', 'CSR', 'Anna', { ibExtAnswered: 5 })]);
  assert.equal(r.out.ok, true);
  assert.equal(r.out.changed, 1);
  assert.match(r.log, /BEFORE\s+backfillDirectCallToNeon\(\)/);
  assert.match(r.log, /Anna \(CSR\): answered \+2, missed 0, missed while busy 0, talk 0:00:00/);
  const same = runDirect({ DIRECT_BEFORE_AFTER_FROM: '2026-11-03', DIRECT_BEFORE_AFTER_TO: '2026-11-03' },
    [dcRow('2026-11-03', 'CSR', 'Anna')], [dcRow('2026-11-03', 'CSR', 'Anna')]);
  assert.match(same.log, /ALREADY run over these dates/);
});

test('Direct: refusals -- no window, over a batch, no sheet, Neon unreachable', function () {
  assert.match(runDirect({}, [], []).out.error, /missing or invalid/);
  const w = { DIRECT_BEFORE_AFTER_FROM: '2026-11-03', DIRECT_BEFORE_AFTER_TO: '2026-11-03' };
  assert.match(runDirect({ DIRECT_BEFORE_AFTER_FROM: '2026-10-01', DIRECT_BEFORE_AFTER_TO: '2026-11-15' }, [], []).out.error, /over 31 days/);
  assert.match(runDirect(w, null, []).out.error, /sheet missing or empty/);
  const u = runDirect(w, [dcRow('2026-11-03', 'CSR', 'Anna')], null);
  assert.match(u.out.error, /Neon unreachable/);
  assert.equal(u.out.dates.length, 0);
});

test('Direct: the Neon read maps every stored column, is metered, closes its connection, and a failed read is null', function () {
  const real = hd.ctx.getDashboardNeonConn_;
  let closed = 0, sql = '';
  const neonRow = { date: '2026-11-03', dept: 'CSR ', agent: 'Anna' };
  DC_FIELDS.forEach(function (f, i) { neonRow[f] = i + 1; });
  hd.ctx.getDashboardNeonConn_ = function () {
    return {
      createStatement: function () {
        return {
          setQueryTimeout: queryTimeout(),
          executeQuery: function (q) {
            sql = q;
            return { next: function () { return true; }, getString: function () { return JSON.stringify([neonRow]); }, close: function () {} };
          },
          close: function () {},
        };
      },
      close: function () { closed++; },
    };
  };
  try {
    const rows = J(hd.call('dcNeonHistoryRows_', '2026-11-03', '2026-11-04'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].dept, 'CSR', 'trimmed, as the sheet reader trims');
    DC_FIELDS.forEach(function (f, i) { assert.equal(rows[0][f], i + 1, f); });
    assert.match(sql, /FROM direct_call_history WHERE call_date BETWEEN '2026-11-03'::date AND '2026-11-04'::date/);
    assert.equal(closed, 1);
    hd.ctx.getDashboardNeonConn_ = function () {
      return { createStatement: function () { throw new Error('boom'); }, close: function () { closed++; } };
    };
    assert.equal(hd.call('dcNeonHistoryRows_', '2026-11-03', '2026-11-04'), null);
    assert.equal(closed, 2, 'closed on failure too');
    hd.ctx.getDashboardNeonConn_ = function () { return null; };
    assert.equal(hd.call('dcNeonHistoryRows_', '2026-11-03', '2026-11-04'), null);
  } finally { hd.ctx.getDashboardNeonConn_ = real; }
});

test('Direct: the editor wrapper is admin-gated', function () {
  hd.state.userEmail = 'manager@x.com';
  hd.state.props.ADMIN_EMAILS = 'admin@x.com';
  assert.throws(function () { hd.call('runDirectBeforeAfterReport'); });
});

// ── BA-3: both reports in one editor run ────────────────────────────────────
test('BA-3: runBackfillBeforeAfter stores one window for both reports and runs both; blank reuses; invalid runs nothing', function () {
  const saved = { dqe: hd.ctx.compareDqeBeforeAfter_, direct: hd.ctx.compareDirectBeforeAfter_, gate: hd.ctx.assertAdmin_ };
  hd.ctx.assertAdmin_ = function () {};   // the real gate is exercised at the end
  const seen = [];
  hd.ctx.compareDqeBeforeAfter_ = function () {
    seen.push(['dqe', hd.state.props.DQE_BEFORE_AFTER_FROM, hd.state.props.DQE_BEFORE_AFTER_TO]); return { ok: true };
  };
  hd.ctx.compareDirectBeforeAfter_ = function () {
    seen.push(['direct', hd.state.props.DIRECT_BEFORE_AFTER_FROM, hd.state.props.DIRECT_BEFORE_AFTER_TO]); return { ok: true };
  };
  try {
    hd.state.userEmail = 'admin@x.com';
    hd.state.props.ADMIN_EMAILS = 'admin@x.com';
    hd.state.props.OTHER_KEY = 'kept';
    hd.ctx.BACKFILL_BA_FROM = '2026-09-21';
    hd.ctx.BACKFILL_BA_TO = '2026-09-30';
    hd.call('runBackfillBeforeAfter');
    assert.deepEqual(seen, [['dqe', '2026-09-21', '2026-09-30'], ['direct', '2026-09-21', '2026-09-30']]);
    assert.equal(hd.state.props.OTHER_KEY, 'kept', 'only the four window keys are touched');

    seen.length = 0;
    hd.ctx.BACKFILL_BA_FROM = ''; hd.ctx.BACKFILL_BA_TO = '';
    hd.call('runBackfillBeforeAfter');
    assert.deepEqual(seen.map(function (x) { return x[1]; }), ['2026-09-21', '2026-09-21'], 'blank reuses the stored window');

    seen.length = 0;
    hd.ctx.BACKFILL_BA_FROM = '2026-09-30'; hd.ctx.BACKFILL_BA_TO = '2026-09-21';
    const res = hd.call('runBackfillBeforeAfter');
    assert.match(res.error, /invalid/);
    assert.equal(seen.length, 0, 'an invalid window runs neither report');
    assert.equal(hd.state.props.DQE_BEFORE_AFTER_FROM, '2026-09-21', 'and stores nothing');

    hd.ctx.assertAdmin_ = saved.gate;
    hd.state.userEmail = 'manager@x.com';
    hd.ctx.BACKFILL_BA_FROM = '2026-09-21'; hd.ctx.BACKFILL_BA_TO = '2026-09-30';
    seen.length = 0;
    assert.throws(function () { hd.call('runBackfillBeforeAfter'); }, undefined, 'admin-gated');
    assert.equal(seen.length, 0, 'a non-admin runs nothing');
  } finally {
    hd.ctx.compareDqeBeforeAfter_ = saved.dqe; hd.ctx.compareDirectBeforeAfter_ = saved.direct; hd.ctx.assertAdmin_ = saved.gate;
    hd.ctx.BACKFILL_BA_FROM = ''; hd.ctx.BACKFILL_BA_TO = '';
  }
});
