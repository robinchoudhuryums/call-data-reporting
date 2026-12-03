'use strict';

// FO-261-15 (owner 2026-12-03): the re-import backfill's per-date BEFORE /
// AFTER report. The bulk rebuild writes `DQE Historical Data` with skipNeon,
// so until backfillDQEHistoryUpsert() runs, Neon still holds each date's old
// figures; compareDqeBeforeAfter_ (NeonRead.gs) compares the rebuilt sheet
// (after) with Neon (before). Pinned here: the pure per-date comparison
// (department totals, added / dropped agents, the largest changes, sentinels,
// duplicates, new / gone dates), the window and reachability refusals, the
// log's "run it BEFORE the upsert" line, and that nothing is written.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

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
  const lines = [];
  const real = { Logger: h.ctx.Logger, s: h.ctx.sheetFetchDqeRows_, n: h.ctx.neonFetchDqeRows_, r: h.ctx.buildDeptsByAgent_ };
  Object.keys(h.state.props).forEach(function (k) { delete h.state.props[k]; });
  Object.assign(h.state.props, props);
  const propsBefore = JSON.stringify(h.state.props);
  h.ctx.Logger = { log: function () {
    const a = Array.prototype.slice.call(arguments);
    let i = 1;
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
