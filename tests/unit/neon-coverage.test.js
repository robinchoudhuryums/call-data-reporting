'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// Neon coverage check (NeonCoverage.gs, R7/G-2). Pins the PURE pieces --
// the tolerant display-date parser, the per-date comparison classifier,
// and the inbound zero-row-weekday expectation (holiday + capture-floor
// aware). The JDBC/sheet read wrappers are thin and follow the pinned
// json_agg discipline; the editor-run driver is exercised live.

const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'NeonCoverage.gs'] });

// ── ncCellDateIso_ ──────────────────────────────────────────────────────

test('coverage: ncCellDateIso_ normalizes ISO and M/D/YYYY display values, rejects junk', function () {
  assert.equal(h.ctx.ncCellDateIso_('2026-07-15'), '2026-07-15');
  assert.equal(h.ctx.ncCellDateIso_('7/5/2026'), '2026-07-05');
  assert.equal(h.ctx.ncCellDateIso_('12/30/1899'), '1899-12-30');   // coerced-cell render still parses
  assert.equal(h.ctx.ncCellDateIso_(''), null);
  assert.equal(h.ctx.ncCellDateIso_('Sonia Alvarez'), null);
  assert.equal(h.ctx.ncCellDateIso_('2026-7-5'), null);   // non-padded ISO is not a sheet render
  assert.equal(h.ctx.ncCellDateIso_(null), null);
});

// ── ncCompareCoverage_ ──────────────────────────────────────────────────

test('coverage: classifier splits missing-in-neon / count-mismatch / extra-in-neon, sorted', function () {
  const cmp = h.ctx.ncCompareCoverage_(
    { '2026-07-14': 40, '2026-07-15': 41, '2026-07-16': 39 },
    { '2026-07-14': 40, '2026-07-15': 30, '2026-07-17': 5 }
  );
  // JSON round-trip: vm-realm objects fail strict deepEqual on prototype.
  const j = function (x) { return JSON.parse(JSON.stringify(x)); };
  assert.deepEqual(j(cmp.missingInNeon), [{ date: '2026-07-16', sheetRows: 39 }]);
  assert.deepEqual(j(cmp.countMismatch),
    [{ date: '2026-07-15', sheetRows: 41, neonRows: 30 }]);
  assert.deepEqual(j(cmp.extraInNeon), [{ date: '2026-07-17', neonRows: 5 }]);
});

test('B-2: ncReclassifyTrimmed_ moves extra-in-neon to informational sheetTrimmed under a neon read source', function () {
  const j = function (x) { return JSON.parse(JSON.stringify(x)); };
  const mk = function () {
    return h.ctx.ncCompareCoverage_(
      { '2026-07-15': 41 },
      { '2026-07-15': 41, '2026-07-17': 5 }   // 07-17 exists in Neon only
    );
  };
  // neon source: the trimmed-sheet end state -- not a phantom finding.
  const neon = h.ctx.ncReclassifyTrimmed_(mk(), 'neon');
  assert.equal(neon.extraInNeon.length, 0, 'no phantom findings under neon');
  assert.deepEqual(j(neon.sheetTrimmed), [{ date: '2026-07-17', neonRows: 5 }]);
  // sheet source (and anything else): unchanged -- still a real phantom.
  const sheet = h.ctx.ncReclassifyTrimmed_(mk(), 'sheet');
  assert.deepEqual(j(sheet.extraInNeon), [{ date: '2026-07-17', neonRows: 5 }]);
  assert.equal(sheet.sheetTrimmed, undefined);
  // missing-in-neon stays a finding in BOTH modes (sheet rows must mirror).
  const still = h.ctx.ncReclassifyTrimmed_(
    h.ctx.ncCompareCoverage_({ '2026-07-16': 39 }, {}), 'neon');
  assert.equal(still.missingInNeon.length, 1);
});

test('coverage: identical maps -> no findings; empty maps -> no findings', function () {
  const clean = h.ctx.ncCompareCoverage_({ '2026-07-14': 12 }, { '2026-07-14': 12 });
  assert.equal(clean.missingInNeon.length + clean.countMismatch.length + clean.extraInNeon.length, 0);
  const empty = h.ctx.ncCompareCoverage_({}, {});
  assert.equal(empty.missingInNeon.length + empty.countMismatch.length + empty.extraInNeon.length, 0);
});

// ── ncExpectedWeekdayGaps_ ──────────────────────────────────────────────

// 2026-07-13 is a Monday; 13..17 = Mon..Fri, 18/19 weekend.
test('coverage: inbound gap check flags zero-row weekdays only', function () {
  const gaps = h.ctx.ncExpectedWeekdayGaps_('2026-07-13', '2026-07-19',
    { '2026-07-13': 10, '2026-07-15': 8, '2026-07-16': 9, '2026-07-17': 7 },
    '2026-01-01', function () { return false; });
  assert.deepEqual(Array.from(gaps), ['2026-07-14']);   // weekend days never expected
});

test('coverage: holidays and pre-capture days are not expected', function () {
  const gaps = h.ctx.ncExpectedWeekdayGaps_('2026-07-13', '2026-07-17',
    { '2026-07-16': 9, '2026-07-17': 7 },
    '2026-07-15',                                    // capture began mid-window
    function (iso) { return iso === '2026-07-15'; }  // and the 15th is a holiday
  );
  // 13th/14th predate capture, 15th is a holiday, 16th/17th have rows.
  assert.deepEqual(Array.from(gaps), []);
});

test('coverage: null capture floor (empty table) -> every eligible weekday is a gap', function () {
  const gaps = h.ctx.ncExpectedWeekdayGaps_('2026-07-13', '2026-07-15', {}, null,
    function () { return false; });
  assert.deepEqual(Array.from(gaps), ['2026-07-13', '2026-07-14', '2026-07-15']);
});

// ── ncMissingTableError_ (outbound_calls may predate its capture deploy) ─

test('coverage: missing-table probe errors classify as clean skips, real failures do not', function () {
  assert.equal(h.ctx.ncMissingTableError_('outbound_calls: relation "outbound_calls" does not exist'), true);
  assert.equal(h.ctx.ncMissingTableError_('ERROR: relation "outbound_calls" does not exist (SQLState 42P01)'), true);
  assert.equal(h.ctx.ncMissingTableError_('outbound_calls: connection reset by peer'), false);
  assert.equal(h.ctx.ncMissingTableError_('timeout waiting for connection'), false);
  assert.equal(h.ctx.ncMissingTableError_(''), false);
  assert.equal(h.ctx.ncMissingTableError_(null), false);
});

// ── E1: the Call_Legs retention horizon ─────────────────────────────────

const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

// BRS-8 (scan F64): the tabs are in the CDR Import workbook (CDR_IMPORT_SS_ID),
// not the workbook this project is bound to -- and a workbook that was not
// read must never be reported as holding no sheets.
test('BRS-8: ncCallLegsHorizon_ reads the CDR Import workbook, sorted, ignoring everything else', function () {
  const importSs = makeFakeSpreadsheet({ sheets: {
    'Call_Legs_2026-08-12': [['h']],
    'Call_Legs_2026-08-10': [['h']],
    'Raw Data': [['h']],
    'Call_Legs_junk': [['h']],          // no date suffix -> ignored
  } });
  // The dashboard's own workbook holds a stray tab: it must NOT be what is read.
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2020-01-01': [['h']], 'DQE Historical Data': [['h']] } });
  h.state.spreadsheetsById = { IMP: importSs };
  h.state.props = { CDR_IMPORT_SS_ID: ' IMP ' };
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('ncCallLegsHorizon_'))),
    { state: 'ok', dates: ['2026-08-10', '2026-08-12'], error: '' });

  h.state.spreadsheetsById = { IMP: makeFakeSpreadsheet({ sheets: { 'Raw Data': [['h']] } }) };
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('ncCallLegsHorizon_'))),
    { state: 'ok', dates: [], error: '' }, 'read, and it holds none');
});

test('BRS-8: ncCallLegsHorizon_ says unset / unopened instead of an empty list, and opens the workbook once per execution', function () {
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-08-10': [['h']] } });
  h.state.spreadsheetsById = {};
  h.state.props = {};
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('ncCallLegsHorizon_'))),
    { state: 'unset', dates: [], error: '' }, 'no property: nothing read, and the bound workbook is not a stand-in');

  h.state.props = { CDR_IMPORT_SS_ID: 'IMP' };
  const realOpen = h.ctx.SpreadsheetApp.openById;
  let opens = 0;
  try {
    h.ctx.SpreadsheetApp.openById = function () { opens++; throw new Error('You do not have permission to access the requested document.'); };
    const out = JSON.parse(JSON.stringify(h.call('ncCallLegsHorizon_')));
    assert.equal(out.state, 'unopened');
    assert.deepEqual(out.dates, []);
    assert.match(out.error, /do not have permission/);

    opens = 0;
    const ss = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-08-11': [['h']] } });
    h.ctx.SpreadsheetApp.openById = function () { opens++; return ss; };
    h.inExecution(function () {
      h.ctx.ncCallLegsHorizon_(); h.ctx.ncCallLegsHorizon_();
    });
    assert.equal(opens, 1, 'the two Health rows share one open');
  } finally { h.ctx.SpreadsheetApp.openById = realOpen; }
});

// Fake conn serving ncNeonDateCounts_'s json_agg protocol per table.
function rrConn_(countsByTable, throwFor) {
  return {
    prepareStatement: function (sql) {
      const table = /FROM (\w+) WHERE/.exec(sql)[1];
      return {
        setString: function () {},
        executeQuery: function () {
          if (throwFor && throwFor[table]) throw new Error(throwFor[table]);
          const rows = Object.keys(countsByTable[table] || {}).map(function (d) {
            return { d: d, n: countsByTable[table][d] };
          });
          return {
            next: function () { return true; },
            getString: function () { return JSON.stringify(rows); },
            close: function () {},
          };
        },
        close: function () {},
      };
    },
  };
}

test('E1: ncRetentionRisk_ flags surviving weekdays a table is missing, with the ~last recoverable day', function () {
  // Surviving: Mon 08-10 .. Wed 08-12 (2026-08-10 is a Monday).
  const surviving = ['2026-08-10', '2026-08-11', '2026-08-12'];
  const conn = rrConn_({
    inbound_calls:  { '2026-08-10': 5, '2026-08-12': 7 },   // missing the 11th
    outbound_calls: { '2026-08-10': 2, '2026-08-11': 3, '2026-08-12': 1 },
  });
  const out = JSON.parse(JSON.stringify(h.ctx.ncRetentionRisk_(conn, surviving, null)));
  const ib = out.tables.find(function (t) { return t.table === 'inbound_calls'; });
  const ob = out.tables.find(function (t) { return t.table === 'outbound_calls'; });
  assert.deepEqual(ib.atRisk, [{ date: '2026-08-11', lastDay: '2026-08-25' }],
    'the unmirrored surviving date, with date + NC_RETENTION_DAYS_ as the deadline');
  assert.deepEqual(ob.atRisk, [], 'a fully-mirrored table has nothing at risk');
});

test('E1: a weekend hole and a PRUNED date are not "at risk" -- only surviving weekdays are', function () {
  // Surviving skips the weekend (08-15/16) AND Friday 08-14 already pruned.
  const surviving = ['2026-08-13', '2026-08-17'];   // Thu, then Mon
  const conn = rrConn_({ inbound_calls: {}, outbound_calls: {} });
  const out = JSON.parse(JSON.stringify(h.ctx.ncRetentionRisk_(conn, surviving, null)));
  const ib = out.tables.find(function (t) { return t.table === 'inbound_calls'; });
  assert.deepEqual(ib.atRisk.map(function (a) { return a.date; }),
    ['2026-08-13', '2026-08-17'],
    'Fri 08-14 has NO surviving sheet -- it is already lost, not at risk; the '
    + 'weekend is not an expected capture day');
});

test('E1: a missing table reads as missingTable (deploy-ahead-of-capture), never a throw', function () {
  const conn = rrConn_({ inbound_calls: {} },
    { outbound_calls: 'ERROR: relation "outbound_calls" does not exist' });
  const out = JSON.parse(JSON.stringify(
    h.ctx.ncRetentionRisk_(conn, ['2026-08-11'], null)));
  const ob = out.tables.find(function (t) { return t.table === 'outbound_calls'; });
  assert.equal(ob.missingTable, true);
  assert.deepEqual(ob.atRisk, []);
});


// ── Batch 2 (2026-09-03): O-5 anchored missing-table match, O-6 email order ──

test('O-5: only the undefined_table shape is a clean skip -- a missing COLUMN is a real failure', function () {
  assert.equal(h.ctx.ncMissingTableError_('ERROR: column "queue_split" does not exist'), false,
    'schema drift used to read as "table not created yet"');
  assert.equal(h.ctx.ncMissingTableError_('function foo() does not exist'), false);
  assert.equal(h.ctx.ncMissingTableError_('relation "inbound_calls" does not exist'), true);
  // NeonBackup.gs carries the same anchored regex inline.
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'NeonBackup.gs'), 'utf8');
  assert.ok(src.indexOf('/relation "[^"]*" does not exist/i') !== -1, 'NeonBackup.gs anchored too');
  assert.ok(src.indexOf('|does not exist/i') === -1, 'the over-broad alternative is gone');
});

test('O-6: ncClockBoundSuffix_ names the clock-bound dates for the stored result', function () {
  const f = h.ctx.ncClockBoundSuffix_;
  assert.equal(f([]), '');
  assert.equal(f([{ table: 'inbound_calls', zeroRowWeekdays: [] }]), '');
  assert.equal(f([{ table: 'inbound_calls', zeroRowWeekdays: ['2026-08-19', '2026-08-20'] },
                  { table: 'outbound_calls', skipped: 'x' },
                  { table: 'other', zeroRowWeekdays: ['2026-08-21'] }]),
    ' | clock-bound: inbound_calls 2026-08-19,2026-08-20; other 2026-08-21');
  const many = []; for (let i = 1; i <= 30; i++) many.push('2026-07-' + String(i).padStart(2, '0'));
  assert.match(f([{ table: 't', zeroRowWeekdays: many }]), / \+5 more$/, 'capped per table');
});

test('O-6: the coverage email lists the no-sheet (clock-bound) tables FIRST, so the line cap cannot cut them', function () {
  h.state.sentEmails.length = 0;
  h.ctx.getAdminEmails_ = function () { return ['admin@x.com']; };
  // 60 sheet-vs-Neon findings (well past NEON_COVERAGE_MAX_EMAIL_LINES) and 2
  // clock-bound dates that used to be appended LAST and truncated away.
  const missing = []; for (let i = 0; i < 60; i++) missing.push({ date: '2026-06-' + String((i % 28) + 1).padStart(2, '0'), sheetRows: 5 });
  const out = {
    from: '2026-06-01', to: '2026-08-31', findings: 62, errors: [],
    tables: [{ table: 'dqe_history', sheet: 'DQE Historical Data', fix: 'upsert',
               missingInNeon: missing, countMismatch: [], extraInNeon: [] }],
    noSheet: [{ table: 'inbound_calls', captureStart: '2026-05-01', zeroRowWeekdays: ['2026-08-19', '2026-08-20'], fix: 'force re-import' },
              { table: 'outbound_calls', skipped: 'table not created yet' }],
  };
  try { h.call('ncEmailResult_', out, 'GAPS 62'); } finally { delete h.ctx.getAdminEmails_; }
  assert.equal(h.state.sentEmails.length, 1);
  const body = h.state.sentEmails[0].body;
  const lines = body.split('\n');
  const first = lines.findIndex(function (l) { return /inbound_calls \(no sheet primary\)/.test(l); });
  const firstTable = lines.findIndex(function (l) { return /dqe_history/.test(l); });
  assert.ok(first !== -1 && first < firstTable, 'clock-bound table precedes the sheet-vs-Neon tables');
  assert.match(body, /CLOCK-BOUND/);
  assert.match(body, /2026-08-19, 2026-08-20/, 'the perishable dates survive the truncation');
  assert.match(body, /detail truncated/, 'and the cap still applies to the rest');
});

// R36: the editor cannot pass arguments and the property store is past the
// settings page's display cap, so the window is overridable per call and two
// named wrappers exist.
test('R36: opts.days overrides NEON_COVERAGE_DAYS for one run; the wrappers pin their windows', function () {
  const seen = [];
  const real = h.ctx.runNeonCoverageCheck;
  h.ctx.runNeonCoverageCheck = function (o) { seen.push(o); return { from: 'x' }; };
  try {
    h.call('runNeonCoverageCheckFullYear');
    h.call('runNeonCoverageCheckQuarter');
    assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ days: 366 }, { days: 90 }]);
  } finally { h.ctx.runNeonCoverageCheck = real; }
});

// OD-1 (broad-scan 2026-09-17): a missing sheet used to be a silent skip and
// the outcome still read "ok clean" -- the check had simply stopped covering
// that table (a renamed tab, or a SPREADSHEET_ID copy without it). It is now a
// probe error, so the outcome leads FAILED-PROBE like any other failed table.
test('OD-1: a missing sheet is a probe error, never part of an "ok clean" run', function () {
  h.state.userEmail = 'admin@x.com';
  h.state.props = { ADMIN_EMAILS: 'admin@x.com', SPREADSHEET_ID: 'fake' };
  const saved = {};
  const stub = function (name, fn) { saved[name] = h.ctx[name]; h.ctx[name] = fn; };
  stub('getDashboardNeonConn_', function () { return { close: function () {} }; });
  stub('openSpreadsheet_', function () { return { getSheetByName: function () { return null; } }; });
  stub('ncNeonDateCounts_', function () { return {}; });
  stub('ncNeonMinDate_', function () { return null; });
  stub('ncExpectedWeekdayGaps_', function () { return []; });
  stub('ncEmailResult_', function () {});
  stub('ncSheetDateCounts_', function (ss, sheetName) { return sheetName === 'Direct Call History' ? null : {}; });
  try {
    const out = h.call('runNeonCoverageCheck', { days: 7 });
    assert.equal(out.errors.length, 1);
    assert.match(out.errors[0], /direct_call_history: sheet "Direct Call History" is missing -- table NOT checked/);
    assert.match(h.state.props.NEON_COVERAGE_LAST_RESULT, /^FAILED-PROBE 1 table probe error\(s\)/);
    // Every sheet present -> genuinely clean.
    h.ctx.ncSheetDateCounts_ = function () { return {}; };
    h.call('runNeonCoverageCheck', { days: 7 });
    assert.match(h.state.props.NEON_COVERAGE_LAST_RESULT, /^ok clean/);
  } finally {
    Object.keys(saved).forEach(function (k) { if (saved[k] === undefined) delete h.ctx[k]; else h.ctx[k] = saved[k]; });
  }
});


// ---- OD-6 (broad-scan 2026-09-17): the readers' resolver + an unparsed tally --

test('OD-6: with Data.gs in scope ncCellDateIso_ resolves through rowDateIso_ (Date / serial / M/D/YY), keyed in the given TZ', function () {
  const h2 = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'NeonCoverage.gs'] });
  assert.equal(h2.ctx.ncCellDateIso_('7/5/26'), '2026-07-05', 'the M/D/YY render the readers accept');
  assert.equal(h2.ctx.ncCellDateIso_(new Date(Date.UTC(2026, 6, 15, 6)), 'America/Mexico_City'), '2026-07-15', 'a Date keys the sheet-TZ day');
  assert.equal(h2.ctx.ncCellDateIso_(46000), '2025-12-09', 'a serial parses like the readers');
  assert.equal(h2.ctx.ncCellDateIso_('Sonia Alvarez'), null);
});

test('OD-6: ncSheetDateCounts_ tallies unparsed date cells instead of dropping them silently', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const ss = makeFakeSpreadsheet({ sheets: {
    'DQE Historical Data': [['Month', 'Date', 'Agent'],
      ['J', '2026-07-15', 'a'], ['J', '7/15/2026', 'b'], ['J', 'not a date', 'c'], ['J', '', 'd']],
  } });
  const counts = h.ctx.ncSheetDateCounts_(ss, 'DQE Historical Data', 2, '2026-07-01', '2026-07-31');
  assert.equal(counts['2026-07-15'], 2);
  assert.equal(counts._unparsed, 1, 'the junk cell is tallied (blank is not)');
  assert.deepEqual(Object.keys(counts), ['2026-07-15'], 'the tally is non-enumerable: the counts map stays a map');
});

// ── G3 (cycle 261 E1): the per-call completeness ledger ─────────────────────
// The four per-call stores lined up against EACH OTHER per workday, each
// floored at its own capture start. F1 (PCC-1) was a day the inbound and
// outbound stores held while direct_calls had none -- no signal said so.
function ledgerConn_(countsByTable, minByTable, throwFor) {
  const base = rrConn_(countsByTable, throwFor);
  base.createStatement = function () {
    return {
      executeQuery: function (sql) {
        const table = /FROM (\w+)/.exec(sql)[1];
        if (throwFor && throwFor[table]) throw new Error(throwFor[table]);
        const d = minByTable[table] || null;
        return { next: function () { return true; }, getString: function () { return d; }, close: function () {} };
      },
      close: function () {},
    };
  };
  return base;
}
const WEEK_ = { '2026-08-10': 4, '2026-08-11': 4, '2026-08-12': 4, '2026-08-13': 4, '2026-08-14': 4 };   // Mon-Fri

test('G3: the ledger names the workday a store missed while the others hold it, floors each store at its capture start', function () {
  const conn = ledgerConn_({
    inbound_calls: WEEK_, outbound_calls: WEEK_, direct_call_history: WEEK_,
    direct_calls: { '2026-08-10': 2, '2026-08-11': 2, '2026-08-13': 2, '2026-08-14': 2 },   // the 12th is missing (F1 shape)
  }, { inbound_calls: '2026-07-01', outbound_calls: '2026-08-12', direct_calls: '2026-07-01', direct_call_history: '2026-01-01' });
  const L = JSON.parse(JSON.stringify(h.ctx.ncPerCallLedger_(conn, '2026-08-10', '2026-08-16', null)));
  assert.deepEqual(L.dates, [{ date: '2026-08-12', missing: ['direct_calls'],
    present: ['inbound_calls', 'outbound_calls', 'direct_call_history'] }],
    'outbound_calls began on the 12th: the 10th and 11th are before its capture, not gaps; the weekend is not a workday');
  const row = JSON.parse(JSON.stringify(h.ctx.ncPerCallLedgerRow_(L, '2026-08-10', '2026-08-16')));
  assert.equal(row.status, 'warn');
  assert.match(row.value, /^1 workday\(s\) with a per-call store empty: 2026-08-12 direct_calls empty/);
  assert.match(row.hint, /rebuildDirectCallHeldDates/);
  assert.match(row.hint, /F1 shape/);
});

test('G3: a day NO store holds is a missing import; an empty or absent store is "not captured yet"; a read error is never ok', function () {
  const conn = ledgerConn_({
    inbound_calls: { '2026-08-10': 1, '2026-08-12': 1 }, outbound_calls: { '2026-08-10': 1, '2026-08-12': 1 },
  }, { inbound_calls: '2026-08-01', outbound_calls: '2026-08-01' }, { direct_call_history: 'relation "direct_call_history" does not exist' });
  const L = JSON.parse(JSON.stringify(h.ctx.ncPerCallLedger_(conn, '2026-08-10', '2026-08-12', null)));
  assert.deepEqual(L.dates.map(function (d) { return d.date; }), ['2026-08-11']);
  const row = JSON.parse(JSON.stringify(h.ctx.ncPerCallLedgerRow_(L, '2026-08-10', '2026-08-12')));
  assert.match(row.value, /2026-08-11 no per-call data at all/, 'every captured store missed it: a missing import');
  assert.match(row.hint, /Not captured yet: direct_calls, direct_call_history/, 'direct_calls has no rows at all; the other table is not created');
  // Every captured store whole -> ok, naming the stores and the window.
  const ok = JSON.parse(JSON.stringify(h.ctx.ncPerCallLedgerRow_(
    h.ctx.ncPerCallLedger_(ledgerConn_({ inbound_calls: WEEK_ }, { inbound_calls: '2026-08-01' }), '2026-08-10', '2026-08-14', null),
    '2026-08-10', '2026-08-14')));
  assert.equal(ok.status, 'ok');
  assert.match(ok.value, /every workday 2026-08-10 to 2026-08-14 is in every captured store \(inbound_calls\)/);
  // A store that cannot be read is a warn, never a green "every workday".
  const bad = JSON.parse(JSON.stringify(h.ctx.ncPerCallLedgerRow_(
    h.ctx.ncPerCallLedger_(ledgerConn_({ inbound_calls: WEEK_ }, { inbound_calls: '2026-08-01' }, { outbound_calls: 'canceling statement due to statement timeout' }),
      '2026-08-10', '2026-08-14', null), '2026-08-10', '2026-08-14')));
  assert.equal(bad.status, 'warn');
  assert.match(bad.hint, /Could not check: outbound_calls: canceling statement/);
});

test('G3: the Health page carries the ledger row in its Neon half, on the shared connection', function () {
  const hs = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'DeptConfig.gs', 'SystemHealth.gs', 'NeonCoverage.gs'] });
  hs.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com', NEON_HOST: 'h' };
  hs.state.userEmail = 'admin@x.com';
  hs.state.spreadsheet = makeFakeSpreadsheet({ sheets: {} });
  const conn = ledgerConn_({ inbound_calls: WEEK_ }, { inbound_calls: '2026-08-10' });   // captured from the 10th
  let opened = 0;
  hs.ctx.getDashboardNeonConn_ = function () { opened++; return conn; };
  hs.ctx.getLatestDataDate = function () { return '2026-08-14'; };
  const rows = hs.call('getSystemHealth', { part: 'neon' }).rows;
  const row = rows.filter(function (r) { return r.key === 'percall-ledger'; })[0];
  assert.ok(row, 'the row is on the page');
  assert.equal(row.section, 'neon');
  assert.match(row.value, /2026-07-16 to 2026-08-14/, 'a 30-day window ending at the latest DQE date');
  assert.equal(opened, 1, 'one shared connection for the Neon half');
  // Neon unreachable: muted, not measured.
  hs.ctx.getDashboardNeonConn_ = function () { return null; };
  const r2 = hs.call('getSystemHealth', { part: 'neon' }).rows.filter(function (r) { return r.key === 'percall-ledger'; })[0];
  assert.equal(r2.status, 'muted');
  assert.match(r2.value, /Neon unreachable/);
});
