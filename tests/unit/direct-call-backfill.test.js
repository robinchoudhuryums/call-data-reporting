'use strict';

// Phase 3: backfillDirectCallToNeon (cdr-import) -- the deferred end-pass that
// mirrors the whole `Direct Call History` sheet to Neon direct_call_history
// with ON CONFLICT DO UPDATE, following the DQE skipNeon + backfill pattern.
// A fake JDBC conn captures the upsert SQL + binds so we can assert: it reads
// the sheet, binds call_date/month_year PER ROW (multi-date), issues the
// ON CONFLICT DO UPDATE, opens ONE connection, and survives empty/missing
// sheets. Also pins the shared dcUpsertRows_ SQL shape (the refactor guard).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'directCallMetrics.js'] });

const HEADERS = [
  'Month Year', 'Date', 'Department', 'Agent',
  'IB Int Answered', 'IB Int Missed (free)', 'IB Int Missed (busy)', 'IB Int Talk (s)',
  'IB Ext Answered', 'IB Ext Missed (free)', 'IB Ext Missed (busy)', 'IB Ext Talk (s)',
  'OB Int Total', 'OB Int Connected', 'OB Int Talk (s)',
  'OB Ext Total', 'OB Ext Connected', 'OB Ext Talk (s)',
];
// Two dates, three agent-day rows.
const SHEET_ROWS = [
  ['March 2026', '03/09/2026', 'CSR', 'Anna', 8, 1, 0, 480, 12, 2, 1, 720, 3, 2, 120, 4, 3, 200],
  ['March 2026', '03/09/2026', 'CSR', 'Bob',  4, 0, 0, 240, 6, 1, 0, 360, 2, 1, 60, 1, 1, 50],
  ['March 2026', '03/10/2026', 'CSR', 'Anna', 5, 1, 0, 300, 7, 0, 0, 420, 1, 1, 30, 2, 2, 90],
];

// Fake JDBC conn that records every statement -- the R39 inline-literal
// upserts (createStatement().execute(sql)) AND the bound ones (the DELETE,
// plus the oversize fallback) -- with binds and commits.
function fakeConn(capture) {
  let auto = true;
  function stmt(sql) {
    const binds = [];
    return {
      _sql: sql, _binds: binds,
      setString: function (i, v) { binds[i - 1] = v; },
      setInt: function (i, v) { binds[i - 1] = v; },
      execute: function () { capture.executed.push({ sql: sql, binds: binds.slice(), bound: true }); return true; },
      // DBR-1: the backfill's per-date DELETE reports how many rows it removed
      // (capture.deleted[date], default 0).
      executeUpdate: function () {
        capture.executed.push({ sql: sql, binds: binds.slice(), bound: true });
        return (capture.deleted && capture.deleted[binds[0]]) || 0;
      },
      close: function () {},
    };
  }
  return {
    setAutoCommit: function (v) { auto = v; capture.autoCommit = v; },
    createStatement: function () {
      return {
        execute: function (sql) {
          if (/^CREATE TABLE/.test(sql)) { capture.ddl++; return true; }   // CREATE TABLE
          capture.executed.push({ sql: sql, binds: [], bound: false });
          return true;
        },
        close: function () {},
      };
    },
    prepareStatement: function (sql) { const s = stmt(sql); capture.prepared.push(s); return s; },
    commit: function () { capture.commits++; },
    rollback: function () { capture.rollbacks++; },
    close: function () { capture.closes++; },
  };
}

// Decode an inline upsert's VALUES list into rows of 18 JS values (dollar-
// quoted text -> string, bare numbers -> number, NULL -> null).
function tuplesOf(sql) {
  const vals = sql.slice(sql.indexOf(' VALUES ') + 8, sql.indexOf(' ON CONFLICT'));
  const re = /\$(nqx*)\$([\s\S]*?)\$\1\$|NULL|-?\d+(?:\.\d+)?/g;
  const toks = [];
  let m;
  while ((m = re.exec(vals)) !== null) {
    if (m[1] !== undefined) toks.push(m[2]);
    else if (m[0] === 'NULL') toks.push(null);
    else toks.push(Number(m[0]));
  }
  const rows = [];
  for (let i = 0; i < toks.length; i += 18) rows.push(toks.slice(i, i + 18));
  return rows;
}
// The bound path's binds, chunked per row, for the parity test.
function boundRowsOf(binds) {
  const rows = [];
  for (let i = 0; i < binds.length; i += 18) rows.push(binds.slice(i, i + 18));
  return rows;
}
const JDBC_SQL_CAP = 44000;

function install(sheetRows) {
  h.state.props.SPREADSHEET_ID = 'fake';
  delete h.state.props.DIRECT_UPSERT_RESUME;
  delete h.state.props.DIRECT_UPSERT_SINCE;
  h.ctx.getTargetSsId_ = function () { return 'fake'; };   // openById -> the fake SS
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: sheetRows ? { 'Direct Call History': [HEADERS].concat(sheetRows) } : {},
  });
}

test('backfillDirectCallToNeon: one connection, each date replaced (DELETE + upsert, one commit per date)', function () {
  install(SHEET_ROWS);
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  let opened = 0;
  h.ctx.getReachableNeonConn_ = function () { opened++; return fakeConn(cap); };

  const res = h.call('backfillDirectCallToNeon');
  assert.equal(res.upserted, 3);
  assert.equal(res.dates, 2);
  assert.equal(opened, 1, 'opens exactly one connection for the whole pass');
  assert.equal(cap.autoCommit, false, 'runs in an explicit transaction');
  assert.ok(cap.ddl >= 1, 'ensures the table');
  // DBR-1: per date, the DELETE then that date's upsert, then a commit.
  assert.deepEqual(cap.executed.map(function (e) { return /^DELETE/.test(e.sql) ? 'DEL ' + e.binds[0] : 'UPS ' + tuplesOf(e.sql).map(function (r) { return r[1]; }).join(','); }),
    ['DEL 2026-03-09', 'UPS 2026-03-09,2026-03-09', 'DEL 2026-03-10', 'UPS 2026-03-10']);
  assert.equal(cap.commits, 2, 'each date commits on its own');
  assert.equal(cap.closes, 1);

  const ex = cap.executed[1];
  assert.match(ex.sql, /INSERT INTO direct_call_history/);
  assert.match(ex.sql, /ON CONFLICT \(call_date, department, agent_name\) DO UPDATE SET/);
  assert.match(ex.sql, /updated_at = now\(\)/);
  assert.ok(!/call_date = EXCLUDED/.test(ex.sql), 'PK columns are not in the UPDATE set');

  // R39: inline literals, zero binds. 3 rows * 18 values. Row 0:
  // monthYear, isoDate, dept, agent, then the 14 metrics.
  assert.equal(ex.bound, false, 'the upsert is inline (R39), not a prepared statement');
  assert.equal(ex.binds.length, 0);
  const rows = tuplesOf(ex.sql);
  assert.equal(rows.length, 2);
  assert.equal(rows[0][0], 'March 2026');
  assert.equal(rows[0][1], '2026-03-09', 'call_date rendered per row (ISO from MM/DD/YYYY)');
  assert.equal(rows[0][2], 'CSR');
  assert.equal(rows[0][3], 'Anna');
  assert.deepEqual(rows[0].slice(4), [8, 1, 0, 480, 12, 2, 1, 720, 3, 2, 120, 4, 3, 200]);
  assert.equal(tuplesOf(cap.executed[3].sql)[0][1], '2026-03-10', 'multi-date: the second date carries its own date');
});

test('DBR-1: an agent the rebuild dropped is removed from Neon, and the count is said', function () {
  install(SHEET_ROWS);
  // Neon held 3 rows on 03/09 (one agent the rebuild no longer credits) and 1 on 03/10.
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0, deleted: { '2026-03-09': 3, '2026-03-10': 1 } };
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const log = [];
  const prevLog = h.ctx.Logger;
  h.ctx.Logger = { log: function () { log.push(Array.prototype.slice.call(arguments).join(' ')); } };
  try {
    const res = h.call('backfillDirectCallToNeon');
    assert.equal(res.removed, 1, 'the phantom row is gone');
    assert.equal(res.upserted, 3);
  } finally { h.ctx.Logger = prevLog; }
});

test('DBR-1: a failed date rolls back alone; earlier dates stay committed and the pointer resumes after them', function () {
  install(SHEET_ROWS);
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.ctx.getReachableNeonConn_ = function () {
    const c = fakeConn(cap);
    const create = c.createStatement;
    c.createStatement = function () {
      const st = create();
      const ex = st.execute;
      st.execute = function (sql) { if (/'2026-03-10'|\$nq\$2026-03-10/.test(sql) || /2026-03-10/.test(sql) && /INSERT/.test(sql)) throw new Error('boom'); return ex(sql); };
      return st;
    };
    return c;
  };
  assert.throws(function () { h.call('backfillDirectCallToNeon'); }, /boom/);
  assert.equal(cap.commits, 1, '03/09 committed');
  assert.equal(cap.rollbacks, 1, '03/10 rolled back');
  const st = JSON.parse(h.state.props.DIRECT_UPSERT_RESUME);
  assert.equal(st.afterDate, '2026-03-09');

  // The re-run picks up at 03/10 only.
  const cap2 = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap2); };
  const res = h.call('backfillDirectCallToNeon');
  assert.equal(res.dates, 1);
  assert.equal(cap2.executed[0].binds[0], '2026-03-10');
  assert.equal(h.state.props.DIRECT_UPSERT_RESUME, undefined, 'cleared on completion');
});

test('DIRECT_UPSERT_SINCE date floor limits which rows upsert', function () {
  install(SHEET_ROWS);
  h.state.props.DIRECT_UPSERT_SINCE = '2026-03-10';
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const res = h.call('backfillDirectCallToNeon');
  assert.equal(res.upserted, 1, 'only the 03/10 row is on/after the floor');
  assert.deepEqual(cap.executed.filter(function (e) { return /^DELETE/.test(e.sql); }).map(function (e) { return e.binds[0]; }),
    ['2026-03-10'], 'only the floor\'s dates are replaced; 03/09 is never cleared');
  const rows = tuplesOf(cap.executed[1].sql);
  assert.equal(rows.length, 1);
  assert.equal(rows[0][1], '2026-03-10');
});

test('missing sheet / unreachable Neon -> clean no-op', function () {
  install(null);   // no Direct Call History sheet
  h.ctx.getReachableNeonConn_ = function () { throw new Error('should not be called'); };
  assert.equal(h.call('backfillDirectCallToNeon').upserted, 0);

  install(SHEET_ROWS);
  h.ctx.getReachableNeonConn_ = function () { return null; };   // unreachable
  const res = h.call('backfillDirectCallToNeon');
  assert.equal(res.upserted, 0);
  assert.equal(res.unreachable, true);
});

test('dcUpsertRows_ + writeDirectCallRowsToNeon_ share the same single-date SQL', function () {
  // The daily writer routes through dcUpsertRows_; assert the single-date path
  // still emits one ON CONFLICT statement binding the shared (monthYear,isoDate)
  // across all rows (the refactor guard).
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const rows = [
    { agent: 'Anna', dept: 'CSR', ib_int_answered: 8, ib_int_missed_free: 1, ib_int_missed_busy: 0,
      ib_int_talk_sec: 480, ib_ext_answered: 12, ib_ext_missed_free: 2, ib_ext_missed_busy: 1,
      ib_ext_talk_sec: 720, ob_int_total: 3, ob_int_connected: 2, ob_int_talk_sec: 120,
      ob_ext_total: 4, ob_ext_connected: 3, ob_ext_talk_sec: 200 },
  ];
  const res = h.call('writeDirectCallRowsToNeon_', rows, 'March 2026', '2026-03-09');
  assert.equal(res.inserted, 1);
  // IMP-5: the daily single-date writer is AUTHORITATIVE -- it deletes the
  // date's rows in the same transaction before the upsert, so a force
  // re-import whose rebuilt day drops an agent removes the phantom Neon
  // row. (The multi-date backfill replaces each date the same way, DBR-1.)
  assert.equal(cap.executed.length, 2, 'DELETE + upsert');
  assert.match(cap.executed[0].sql, /DELETE FROM direct_call_history WHERE call_date = \?::date/);
  assert.equal(cap.executed[0].binds[0], '2026-03-09');
  assert.match(cap.executed[1].sql, /ON CONFLICT \(call_date, department, agent_name\) DO UPDATE SET/);
  assert.equal(tuplesOf(cap.executed[1].sql)[0][1], '2026-03-09');
  assert.equal(cap.commits, 1, 'delete + upsert commit atomically');
});

test('P-5: an EMPTY row set still clears the date in Neon (matches the sheet delete)', function () {
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const res = h.call('writeDirectCallRowsToNeon_', [], 'March 2026', '2026-03-09');
  assert.equal(res.inserted, 0);
  assert.equal(cap.executed.length, 1, 'DELETE only -- no upsert for zero rows');
  assert.match(cap.executed[0].sql, /DELETE FROM direct_call_history WHERE call_date = \?::date/);
  assert.equal(cap.executed[0].binds[0], '2026-03-09');
  assert.equal(cap.commits, 1, 'the delete IS the correction and commits');
});

test('P-5: empty rows with NO date is still a clean no-op (nothing to clear)', function () {
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  const res = h.call('writeDirectCallRowsToNeon_', [], 'March 2026', null);
  assert.equal(res.inserted, 0);
  assert.equal(cap.executed.length, 0, 'no connection work without a date');
});

test('C-5: an EMPTY roster read refuses the rebuild (delete-then-rewrite must not erase the date)', function () {
  // dcBuildExtMaps_ silently returns empty maps on a blank config read; with
  // no agent extensions the engine cannot produce rows, so the refresh would
  // delete the date's sheet + Neon rows and write nothing (the C-5 loss
  // signature). buildDirectCallFromRaw_ must throw BEFORE any write -- ss is
  // null here to prove nothing was touched.
  const rawDisp = [
    ['CALL ID', 'LEG', 'START', 'x'],
    ['1', '1', '03/09/2026 10:00:00', 'x'],
  ];
  const emptyConfig = { getLastRow: function () { return 1; } };
  assert.throws(function () {
    h.fn('buildDirectCallFromRaw_')(null, rawDisp, emptyConfig, {});
  }, /ZERO agent[\s\S]*extensions/);
});

test('P-4: buildDirectCallFromRaw_ refuses a derived date that disagrees with expectedDate', function () {
  // The guard throws BEFORE any sheet/Neon write touches the derived date, so
  // ss/configSheet are never reached -- pass nulls to prove it.
  const rawDisp = [
    ['CALL ID', 'LEG', 'START', 'x'],
    ['1', '1', '03/08/2026 10:00:00', 'x'],   // stray carry-over first row (D-1)
  ];
  assert.throws(function () {
    h.fn('buildDirectCallFromRaw_')(null, rawDisp, null, { expectedDate: new Date(2026, 2, 9, 12, 0, 0) });
  }, /derives date 2026-03-08 but the caller expected 2026-03-09/);
});

// ING-1 / S2C-3 (broad-scan 2026-09-23): P-7's sibling. A D-1 carry-over leg
// sorts FIRST in Raw Data; the build took the whole day's date from it, so
// P-4 refused a 99%-correct grid on every re-run, and the engine (time-of-day
// only) counted any other-date leg toward the day.
function withBuildStubs(fn) {
  const saved = {};
  ['dcBuildExtMaps_', 'dcWriteSheet_', 'computeDirectCallMetrics'].forEach(function (k) { saved[k] = h.ctx[k]; });
  const seen = { grid: null, wrote: null };
  h.ctx.dcBuildExtMaps_ = function () {
    return { extToAgent: { '201': { name: 'Anna', dept: 'CSR' } }, queueExtSet: new Set(), exclusions: new Set() };
  };
  h.ctx.dcWriteSheet_ = function (ss, rows, monthYear, dateStr) { seen.wrote = { rows: rows, dateStr: dateStr }; return { written: rows.length, deleted: 0 }; };
  h.ctx.computeDirectCallMetrics = function (grid, maps, opts) { seen.grid = grid; return saved.computeDirectCallMetrics(grid, maps, opts); };
  try { return fn(seen); } finally { Object.keys(saved).forEach(function (k) { h.ctx[k] = saved[k]; }); }
}

test('ING-1: a D-1 carry-over FIRST row no longer refuses the day; the date is the first row on expectedDate', function () {
  withBuildStubs(function (seen) {
    const rawDisp = [
      ['CALL ID', 'LEG', 'START'],
      ['0', '1', '03/08/2026 23:58:00'],   // stray carry-over leg, sorts first
      ['1', '1', '03/09/2026 10:00:00'],
      ['2', '1', '03/09/2026 11:00:00'],
    ];
    const res = h.fn('buildDirectCallFromRaw_')(null, rawDisp, null,
      { expectedDate: new Date(2026, 2, 9, 12, 0, 0), skipNeon: true });
    assert.equal(res.isoDate, '2026-03-09');
    assert.equal(res.strayLegsDropped, 1);
    assert.equal(seen.wrote.dateStr, '03/09/2026');
    assert.deepEqual(JSON.parse(JSON.stringify(seen.grid.slice(1).map(function (r) { return r[0]; }))), ['1', '2'], 'the stray leg never reaches the engine');
  });
});

test('S2C-3: an other-date leg ANYWHERE in the grid is dropped, so it cannot count or excuse a miss as busy', function () {
  withBuildStubs(function (seen) {
    // Anna (ext 201) takes an OUTGOING 5-min call at 09:58 on the WRONG date,
    // and misses a direct ring at 10:00 on the build date. Counted by time of
    // day, the stray call made her "busy" (missed_busy) and added outbound
    // activity; dropped, the ring is a plain missed_free.
    function leg(cid, start, dir, caller, callee, talk, calltime, mis, ans) {
      const r = new Array(26).fill('');
      r[0] = cid; r[2] = start; r[5] = dir; r[6] = talk; r[7] = calltime;
      r[8] = caller; r[10] = callee; r[14] = 'N/A'; r[23] = mis; r[25] = ans;
      r[11] = callee === '201' ? 'Anna' : '';   // DCA-2: 8x8 names the person on the extension
      return r;
    }
    const rawDisp = [new Array(26).fill('H'),
      leg('10', '03/10/2026 10:00:00', 'Internal', '305', '201', '0:00:00', '0:00:20', 'Missed', ''),
      leg('9', '03/09/2026 09:58:00', 'Outgoing', '201', '5551234567', '0:05:00', '0:05:00', '', 'Answered'),
    ];
    const res = h.fn('buildDirectCallFromRaw_')(null, rawDisp, null,
      { expectedDate: new Date(2026, 2, 10, 12, 0, 0), skipNeon: true });
    assert.equal(res.strayLegsDropped, 1);
    const anna = seen.wrote.rows.filter(function (r) { return r.agent === 'Anna'; })[0];
    assert.ok(anna, 'Anna has a row');
    assert.equal(anna.ib_int_missed_busy, 0, 'the other-day call no longer excuses the miss');
    assert.equal(anna.ib_int_missed_free, 1);
    assert.equal(anna.ob_ext_total, 0, 'nor counts as outbound activity on the build date');
  });
});

// ── R39: inline-literal upsert pins ─────────────────────────────────────────
function metricRow(agent, extra) {
  return Object.assign({ monthYear: 'March 2026', isoDate: '2026-03-09', dept: 'CSR', agent: agent,
    ib_int_answered: 8, ib_int_missed_free: 1, ib_int_missed_busy: 0, ib_int_talk_sec: 480,
    ib_ext_answered: 12, ib_ext_missed_free: 2, ib_ext_missed_busy: 1, ib_ext_talk_sec: 720,
    ob_int_total: 3, ob_int_connected: 2, ob_int_talk_sec: 120,
    ob_ext_total: 4, ob_ext_connected: 3, ob_ext_talk_sec: 200 }, extra || {});
}

test('R39: inline == bound value-for-value, incl. quotes, NULL month and the `v | 0` coercions', function () {
  const rows = [
    metricRow("O'Brien, Pat", { ib_int_talk_sec: 3.9, ob_ext_total: 'abc', ob_int_talk_sec: null, ob_ext_talk_sec: '12' }),
    metricRow('Dee $nq$ Jones', { monthYear: null, ib_ext_answered: undefined, ob_ext_connected: true }),
  ];
  const inl = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.fn('dcUpsertRows_')(fakeConn(inl), rows);
  assert.equal(inl.executed.length, 1);
  assert.equal(inl.executed[0].bound, false);
  const inline = tuplesOf(inl.executed[0].sql);

  const bnd = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.fn('dcBoundUpsert_')(fakeConn(bnd), rows);
  assert.equal(bnd.executed.length, 1);
  assert.equal(bnd.executed[0].bound, true);
  // The bound path passes `v | 0` to setInt; normalize its 4 text binds
  // the same way the inline decoder does (null stays null).
  const bound = boundRowsOf(bnd.executed[0].binds).map(function (r) {
    return r.map(function (v, i) { return (i < 4 && v !== null && v !== undefined) ? String(v) : (v === undefined ? null : v); });
  });
  assert.deepEqual(inline, bound, 'same values in the same order on both paths');
  assert.equal(inline[0][3], "O'Brien, Pat", 'a quote inside a dollar-quoted literal survives');
  assert.equal(inline[1][3], 'Dee $nq$ Jones', 'a value containing the tag gets a longer tag');
  assert.deepEqual(inline[0].slice(4), [8, 1, 0, 3, 12, 2, 1, 720, 3, 2, 0, 0, 3, 12], '`v | 0` semantics');
  assert.ok(inl.executed[0].sql.indexOf('?') === -1, 'no placeholders anywhere in the inline statement');
});

test('R39: size-packed under the JDBC cap; an oversize tuple alone falls back to the bound statement', function () {
  const rows = [];
  for (let i = 0; i < 1500; i++) rows.push(metricRow('Agent number ' + i, { isoDate: '2026-03-' + String(1 + (i % 28)).padStart(2, '0') }));
  const cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.fn('dcUpsertRows_')(fakeConn(cap), rows);
  assert.ok(cap.executed.length >= 2, 'packed into several statements: ' + cap.executed.length);
  let total = 0;
  cap.executed.forEach(function (e) {
    assert.equal(e.bound, false);
    assert.ok(e.sql.length < JDBC_SQL_CAP, 'under the cap: ' + e.sql.length);
    total += tuplesOf(e.sql).length;
  });
  assert.equal(total, 1500, 'every row present across the statements');
  assert.equal(cap.commits, 0, 'dcUpsertRows_ never commits -- the caller owns the transaction');

  // A single tuple over the cap cannot be packed: it goes through the
  // ORIGINAL bound statement on its own, and the rows around it still inline.
  const huge = metricRow(new Array(31000).join('x'));
  const cap2 = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.fn('dcUpsertRows_')(fakeConn(cap2), [metricRow('A'), huge, metricRow('B')]);
  const bound = cap2.executed.filter(function (e) { return e.bound; });
  const inline = cap2.executed.filter(function (e) { return !e.bound; });
  assert.equal(bound.length, 1, 'exactly the oversize row via bound params');
  assert.equal(bound[0].binds.length, 18);
  assert.equal(bound[0].binds[3].length, 30999);
  assert.equal(inline.reduce(function (n, e) { return n + tuplesOf(e.sql).length; }, 0), 2, 'A and B inline');
});

// ── IG-2 (broad-scan 2026-10-01): the resume pointer is fingerprinted (T-8) ──

function displayGrid(rows) {
  return rows.map(function (r) { return r.map(function (v) { return String(v); }); });
}

test('IG-2 / DBR-1: the date pointer resumes only while the sheet is unchanged', function () {
  const props = h.ctx.PropertiesService.getScriptProperties();
  const data = displayGrid(SHEET_ROWS);
  h.call('dcResumeWrite_', props, '2026-03-09', data);
  const st = JSON.parse(h.state.props.DIRECT_UPSERT_RESUME);
  assert.equal(st.afterDate, '2026-03-09');
  assert.equal(st.rowCount, 3);
  assert.equal(h.call('dcResumeRead_', props, data), '2026-03-09', 'unchanged sheet -> resume after that date');
  assert.equal(h.call('dcResumeRead_', props, data.slice(0, 2)), null, 'row count changed -> restart');

  h.state.props.DIRECT_UPSERT_RESUME = '2';
  assert.equal(h.call('dcResumeRead_', props, data), null, 'a legacy bare index -> restart');
  h.state.props.DIRECT_UPSERT_RESUME = JSON.stringify({ index: 2, rowCount: 3, key: 'x' });
  assert.equal(h.call('dcResumeRead_', props, data), null, 'an older index pointer -> restart, never a skip');
  delete h.state.props.DIRECT_UPSERT_RESUME;
});

test('IG-2 / DBR-1: backfillDirectCallToNeon honours a valid pointer and restarts on a stale one', function () {
  install(SHEET_ROWS);
  const props = h.ctx.PropertiesService.getScriptProperties();
  h.call('dcResumeWrite_', props, '2026-03-09', displayGrid(SHEET_ROWS));
  let cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  h.ctx.getReachableNeonConn_ = function () { return fakeConn(cap); };
  assert.equal(h.call('backfillDirectCallToNeon').upserted, 1, 'resumed after 03/09: one date left');
  assert.equal(h.state.props.DIRECT_UPSERT_RESUME, undefined, 'cleared on completion');

  install(SHEET_ROWS.slice(0, 2));   // the sheet shrank since the pointer was written
  h.state.props.DIRECT_UPSERT_RESUME = JSON.stringify({ afterDate: '2026-03-09', rowCount: 3 });
  cap = { executed: [], prepared: [], commits: 0, rollbacks: 0, closes: 0, ddl: 0 };
  assert.equal(h.call('backfillDirectCallToNeon').upserted, 2, 'stale pointer -> every date from the first');
});

// ---- ADT-3 (owner 2026-11-06): P-9 for the direct writers -----------------
// ADD COLUMN IF NOT EXISTS takes an ACCESS EXCLUSIVE lock even when the column
// exists; inside the write transaction it held direct_calls locked for the
// whole per-date write. Every CREATE / ALTER must run before setAutoCommit(false).
function seqConn(seq) {
  return {
    setAutoCommit: function (v) { seq.push('AUTOCOMMIT:' + v); },
    createStatement: function () { return { execute: function (sql) { seq.push(String(sql).slice(0, 40)); return true; }, close: function () {} }; },
    prepareStatement: function (sql) {
      return { setString: function () {}, setInt: function () {}, execute: function () { seq.push(String(sql).slice(0, 40)); return true; },
        executeUpdate: function () { seq.push(String(sql).slice(0, 40)); return 0; }, close: function () {} };
    },
    commit: function () { seq.push('COMMIT'); }, rollback: function () { seq.push('ROLLBACK'); }, close: function () {},
  };
}
test('ADT-3 (P-9): the daily direct writer runs every CREATE / ALTER in autocommit before the transaction opens', function () {
  const seq = [];
  h.ctx.getReachableNeonConn_ = function () { return seqConn(seq); };
  const rows = [{ agent: 'Anna', dept: 'CSR', ib_int_answered: 1, ib_int_missed_free: 0, ib_int_missed_busy: 0, ib_int_talk_sec: 30,
    ib_ext_answered: 0, ib_ext_missed_free: 0, ib_ext_missed_busy: 0, ib_ext_talk_sec: 0,
    ob_int_total: 0, ob_int_connected: 0, ob_int_talk_sec: 0, ob_ext_total: 0, ob_ext_connected: 0, ob_ext_talk_sec: 0 }];
  const events = [{ agent: 'Anna', dept: 'CSR', direction: 'in', side: 'int', callId: 'C1', callStart: '09:00:00', ringSec: 4, talkSec: 30,
    outcome: 'answered', inWindow: true, otherName: 'Bob', otherExt: '102', otherNumber: null }];
  const res = JSON.parse(JSON.stringify(h.call('writeDirectCallRowsToNeon_', rows, 'March 2026', '2026-03-09', events)));
  assert.equal(res.events, 1, JSON.stringify(res));
  const iAuto = seq.indexOf('AUTOCOMMIT:false');
  const ddl = seq.map((s, i) => (/^(CREATE TABLE|CREATE INDEX|ALTER TABLE)/.test(s) ? i : -1)).filter((i) => i >= 0);
  const dels = seq.map((s, i) => (/^DELETE FROM/.test(s) ? i : -1)).filter((i) => i >= 0);
  assert.ok(iAuto > 0, 'the transaction opens');
  assert.ok(ddl.length >= 6 && ddl.every((i) => i < iAuto),
    'both tables\' CREATE + the index + every ADD COLUMN (via, dial_in, busy_with) precede setAutoCommit(false): ' + JSON.stringify(seq));
  assert.ok(dels.length === 2 && dels.every((i) => i > iAuto) && seq.indexOf('COMMIT') > Math.max.apply(null, dels),
    'the two per-date DELETEs + inserts stay inside the one transaction');
});

test('ADT-3 (P-9): the multi-date backfill also creates its table before the transaction', function () {
  const seq = [];
  h.state.props = {};
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Direct Call History': [HEADERS].concat(SHEET_ROWS) } });
  h.ctx.getReachableNeonConn_ = function () { return seqConn(seq); };
  h.call('backfillDirectCallToNeon');
  const iAuto = seq.indexOf('AUTOCOMMIT:false');
  const iDdl = seq.findIndex((s) => /^CREATE TABLE/.test(s));
  assert.ok(iDdl >= 0 && iAuto > iDdl, JSON.stringify(seq.slice(0, 6)));
});
