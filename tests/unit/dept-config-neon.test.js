'use strict';

// C2 DAL cutover: Dept Config read from Neon (CONFIG_SOURCE=neon) must produce
// IDENTICAL accessor results to the sheet path, and must fall back to the sheet
// when Neon is unreachable. A fake JDBC connection serves the dept_config
// json_agg payload built from the SAME logical rows the sheet fixture holds.
// (The list columns are stored as the same comma-joined text in both sources,
// so dcParseList_ normalization yields byte-identical lists.)

const { test } = require('node:test');
const { deepEqual, equal, ok } = require('node:assert');   // prototype-agnostic for cross-realm vm values
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'CompanyOverview.gs', 'NeonRead.gs', 'DeptConfig.gs'],
  capture: ['DEPT_CONFIG_HEADERS', 'DEPT_QCD_QUEUES', 'OVERVIEW_PARENT_OF'],
});
const HEADERS = h.consts.DEPT_CONFIG_HEADERS;

// One logical dataset, projected into BOTH sources. `finals` (Final Dept
// Labels, col 11) is non-empty on CSR ON PURPOSE: the A-1 bug was the C2
// migration helpers silently dropping this appended column, and a fixture
// without it could never catch that.
const LOGICAL = [
  { dept: 'CSR', qcd: 'A_Q_Foo, A_Q_Bar', parent: '', excl: 'Robin Choudhury',
    qext: '103, 108', active: true, notes: 'n', inbound: 'A_Q_CSR, Backup CSR',
    finals: 'Customer Success, Inside Sales' },
  { dept: 'Sales', qcd: 'A_Q_Sales', parent: '', excl: '', qext: '', active: true, notes: '', inbound: '', finals: '' },
  { dept: 'PAP', qcd: '', parent: 'Sales', excl: '', qext: '', active: false, notes: 'paused', inbound: '', finals: '' },
];

// Sheet grid row order: Dept | QCD | Parent | TeamExcl | QueueExt | Active | By | At | Notes | InboundAliases | FinalDeptLabels
function sheetRow(r) {
  return [r.dept, r.qcd, r.parent, r.excl, r.qext, r.active ? 'TRUE' : 'FALSE', 'admin@x.com', '', r.notes, r.inbound, r.finals];
}
// Neon json_agg row shape (column names as the read SQL aliases them).
function neonRow(r) {
  return {
    department: r.dept, qcd_queues: r.qcd, overview_parent: r.parent,
    team_avg_excludes: r.excl, queue_ext_overrides: r.qext, active: r.active,
    updated_by: 'admin@x.com', updated_at: '2026-06-01 09:00', notes: r.notes, inbound_aliases: r.inbound,
    final_dept_labels: r.finals,
  };
}

function rsFor(json) {
  let consumed = false;
  return { next: function () { if (consumed) return false; consumed = true; return true; },
           getString: function () { return json; }, close: function () {} };
}
function fakeDeptConfigConn(neonRows) {
  return {
    createStatement: function () {
      return {
        execute: function () { return true; },              // CREATE TABLE IF NOT EXISTS
        executeQuery: function (sql) {
          if (sql.indexOf('FROM dept_config') !== -1) return rsFor(JSON.stringify(neonRows));
          throw new Error('Unexpected SQL: ' + sql);
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

function installSheet() {
  h.state.props.SPREADSHEET_ID = 'fake';
  delete h.state.props.CONFIG_SOURCE;
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Dept Config': [HEADERS].concat(LOGICAL.map(sheetRow)) } });
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
}
function installNeon(conn) {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.props.CONFIG_SOURCE = 'neon';
  h.ctx.getDashboardNeonConn_ = conn;
  // No Dept Config sheet -> proves the read came from Neon, not the sheet.
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {} });
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
}

test('CONFIG_SOURCE=neon: readDeptConfigRows_ matches the sheet path row-for-row', function () {
  installSheet();
  const fromSheet = h.call('readDeptConfigRows_');
  installNeon(function () { return fakeDeptConfigConn(LOGICAL.map(neonRow)); });
  const fromNeon = h.call('readDeptConfigRows_');
  // updatedBy/updatedAt are provenance, not behavior -- compare the rest.
  const strip = function (rows) {
    return rows.map(function (r) {
      return { dept: r.dept, qcdQueues: r.qcdQueues, overviewParent: r.overviewParent,
               teamAvgExcludes: r.teamAvgExcludes, queueExtOverrides: r.queueExtOverrides,
               active: r.active, notes: r.notes, inboundAliases: r.inboundAliases,
               finalDeptLabels: r.finalDeptLabels };
    });
  };
  deepEqual(JSON.parse(JSON.stringify(strip(fromNeon))), JSON.parse(JSON.stringify(strip(fromSheet))));
});

test('CONFIG_SOURCE=neon: accessors resolve identically to the sheet path', function () {
  installSheet();
  const sheetQcd = h.call('getDeptQcdQueues_', 'CSR');
  const sheetExcl = h.call('getTeamAvgExcludes_', 'CSR');
  const sheetExt = h.call('getDeptQueueExtsOverride_', 'CSR');
  const sheetAlias = h.call('getInboundQueueAliases_', 'CSR');
  const sheetParent = h.call('getOverviewParentMap_')['PAP'];

  installNeon(function () { return fakeDeptConfigConn(LOGICAL.map(neonRow)); });
  deepEqual(JSON.parse(JSON.stringify(h.call('getDeptQcdQueues_', 'CSR'))), JSON.parse(JSON.stringify(sheetQcd)));
  deepEqual(JSON.parse(JSON.stringify(h.call('getTeamAvgExcludes_', 'CSR'))), JSON.parse(JSON.stringify(sheetExcl)));
  deepEqual(JSON.parse(JSON.stringify(h.call('getDeptQueueExtsOverride_', 'CSR'))), JSON.parse(JSON.stringify(sheetExt)));
  deepEqual(JSON.parse(JSON.stringify(h.call('getInboundQueueAliases_', 'CSR'))), JSON.parse(JSON.stringify(sheetAlias)));
  // PAP is inactive in both sources -> its parent override is dropped, so the
  // constant (OVERVIEW_PARENT_OF['PAP']='Sales') wins in BOTH.
  equal(h.call('getOverviewParentMap_')['PAP'], sheetParent);
});

test('CONFIG_SOURCE=neon: inactive Neon row is ignored (reverts to constant)', function () {
  installNeon(function () { return fakeDeptConfigConn(LOGICAL.map(neonRow)); });
  // PAP active=false -> getActiveDeptConfigMap_ drops it; qcd falls to constant.
  const c = h.consts.DEPT_QCD_QUEUES && h.consts.DEPT_QCD_QUEUES['PAP'];
  deepEqual(JSON.parse(JSON.stringify(h.call('getDeptQcdQueues_', 'PAP'))),
            JSON.parse(JSON.stringify(c || [])));
});

test('CONFIG_SOURCE=neon but Neon unreachable -> falls back to the sheet', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.props.CONFIG_SOURCE = 'neon';
  h.ctx.getDashboardNeonConn_ = function () { return null; };   // unreachable
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Dept Config': [HEADERS].concat(LOGICAL.map(sheetRow)) } });
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  // Sheet still serves the data despite the neon flag.
  deepEqual(JSON.parse(JSON.stringify(h.call('getDeptQcdQueues_', 'CSR'))), ['A_Q_Foo', 'A_Q_Bar']);
});

test('CORE-5: compareDeptConfigSources on unreachable Neon -> clean:false + error, nothing compared', function () {
  // Sheet has rows; Neon reader yields null (conn failure).
  h.state.userEmail = 'admin@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.props.SPREADSHEET_ID = 'fake';
  h.ctx.assertAdmin_ = function () {};
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Dept Config': [HEADERS].concat(LOGICAL.map(sheetRow)) },
  });
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  const down = h.call('compareDeptConfigSources');
  equal(down.clean, false, 'never PARITY CLEAN when Neon was not read');
  equal(typeof down.error, 'string', 'carries an explicit error');

  // The old false-green case: EMPTY sheet + Neon down used to print
  // PARITY CLEAN ([] vs coerced []).
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Dept Config': [HEADERS] },
  });
  const emptyDown = h.call('compareDeptConfigSources');
  equal(emptyDown.clean, false, 'empty sheet + Neon down is NOT parity');
  equal(typeof emptyDown.error, 'string');

  // Genuinely-empty BOTH sides with Neon reachable stays a legitimate clean.
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  h.ctx.getDashboardNeonConn_ = function () { return fakeDeptConfigConn([]); };
  const bothEmpty = h.call('compareDeptConfigSources');
  equal(bothEmpty.clean, true, 'reachable empty-vs-empty is real parity');
  equal(bothEmpty.error, undefined);
});

test('A-1: the C2 migration helpers carry finalDeptLabels (backfill record + parity key)', function () {
  h.state.userEmail = 'admin@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.props.SPREADSHEET_ID = 'fake';
  h.ctx.assertAdmin_ = function () {};

  // (1) backfillDeptConfigToNeon must pass finalDeptLabels through to the
  // upsert writer. Stub the writer and capture what it receives -- the bug
  // was the record simply omitting the field, so the writer nulled col 11.
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Dept Config': [HEADERS].concat(LOGICAL.map(sheetRow)) },
  });
  const seen = [];
  h.ctx.neonUpsertDeptConfigRow_ = function (rec) { seen.push(rec); };
  h.call('backfillDeptConfigToNeon');
  delete h.ctx.neonUpsertDeptConfigRow_;
  equal(seen.length, LOGICAL.length, 'one upsert per sheet row');
  const csrRec = seen.filter(function (r) { return r.dept === 'CSR'; })[0];
  deepEqual(JSON.parse(JSON.stringify(csrRec.finalDeptLabels)),
            ['Customer Success', 'Inside Sales'],
            'backfill record carries the Final Dept Labels list');

  // (2) compareDeptConfigSources must FLAG a Neon row whose labels were lost
  // (the exact post-bug state: everything else identical, final_dept_labels
  // empty). The old key omitted the field and printed PARITY CLEAN here.
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  const lostLabels = LOGICAL.map(function (r) {
    const n = neonRow(r);
    if (r.dept === 'CSR') n.final_dept_labels = '';
    return n;
  });
  h.ctx.getDashboardNeonConn_ = function () { return fakeDeptConfigConn(lostLabels); };
  const cmp = h.call('compareDeptConfigSources');
  equal(cmp.clean, false, 'label loss must not read as parity');
  deepEqual(JSON.parse(JSON.stringify(cmp.mismatched)), ['CSR']);

  // (3) and with labels intact, the same comparison is clean.
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  h.ctx.getDashboardNeonConn_ = function () { return fakeDeptConfigConn(LOGICAL.map(neonRow)); };
  const ok = h.call('compareDeptConfigSources');
  equal(ok.clean, true, 'parity with the field present on both sides');
});

// S2B-5 (broad-scan 2026-09-23, Batch 11): under CONFIG_SOURCE=neon the SHEET is
// still what cdr-import's capture (INV-54's third consumer) and cdr-report's
// queueOverlapAudit read, so a Neon-only write left them on the pre-flip copy.
// A Neon write is now mirrored to the sheet; a failed mirror is a WARNING.
test('S2B-5: CONFIG_SOURCE=neon writes Neon AND mirrors the row to the sheet', function () {
  const neonWrites = [], neonDeacts = [];
  const origUp = h.ctx.neonUpsertDeptConfigRow_, origDe = h.ctx.neonDeactivateDeptConfig_;
  h.ctx.neonUpsertDeptConfigRow_ = function (rec) { neonWrites.push(rec.dept); };
  h.ctx.neonDeactivateDeptConfig_ = function (d) { neonDeacts.push(d); return 1; };
  try {
    installSheet();
    h.state.props.CONFIG_SOURCE = 'neon';
    const rec = { dept: 'Power', qcdQueues: ['A_Q_Power'], overviewParent: '', teamAvgExcludes: [],
                  queueExtOverrides: [], inboundAliases: ['A_Q_PWR'], finalDeptLabels: [],
                  active: true, notes: '', admin: 'a@x' };
    const warn = h.call('upsertDeptConfigRow_', rec);
    equal(warn, null, 'a clean mirror returns no warning');
    deepEqual(neonWrites, ['Power'], 'Neon is still written (authoritative)');
    const grid = h.state.spreadsheet.getSheetByName('Dept Config').getDataRange().getValues();
    const row = grid.filter(function (r) { return r[0] === 'Power'; })[0];
    ok(row, 'the sheet copy the other projects read now has the row');
    equal(String(row[9]), 'A_Q_PWR', 'including the Inbound queue alias capture needs');

    const de = h.call('deactivateDeptConfig_', 'CSR');
    equal(de.count, 1);
    equal(de.warning, null);
    const csr = h.state.spreadsheet.getSheetByName('Dept Config').getDataRange().getValues()
      .filter(function (r) { return r[0] === 'CSR'; })[0];
    equal(String(csr[5]), 'FALSE', 'the deactivation reached the sheet too');

    // No sheet to mirror into: the save stands (Neon) and says so.
    h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {} });
    const warn2 = h.call('upsertDeptConfigRow_', rec);
    ok(/SHEET copy was not updated/.test(String(warn2)), 'a failed mirror is a warning, not a throw');
  } finally {
    h.ctx.neonUpsertDeptConfigRow_ = origUp;
    h.ctx.neonDeactivateDeptConfig_ = origDe;
    delete h.state.props.CONFIG_SOURCE;
  }
});

test('S2B-5: the sheet source path is unchanged (one write, no mirror, no warning)', function () {
  installSheet();
  const rec = { dept: 'Power', qcdQueues: [], overviewParent: '', teamAvgExcludes: [],
                queueExtOverrides: [], inboundAliases: [], finalDeptLabels: [],
                active: true, notes: '', admin: 'a@x' };
  equal(h.call('upsertDeptConfigRow_', rec), null);
  deepEqual(JSON.parse(JSON.stringify(h.call('deactivateDeptConfig_', 'Sales'))), { count: 1, warning: null });
});

// F42 (broad-scan 2026-10-14): two sheet rows for one dept -- the live reader
// serves the FIRST active one (A-3), the backfill's upserts leave the LAST in
// Neon, and the old gate compared last-vs-last and printed PARITY CLEAN.
test('F42: compareDeptConfigSources fails a duplicated dept by name', function () {
  h.state.userEmail = 'admin@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.props.SPREADSHEET_ID = 'fake';
  h.ctx.assertAdmin_ = function () {};
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  const csr = LOGICAL.filter(function (r) { return r.dept === 'CSR'; })[0];
  const csr2 = Object.assign({}, csr, { notes: 'second copy' });
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Dept Config': [HEADERS].concat(LOGICAL.map(sheetRow)).concat([sheetRow(csr2)]) },
  });
  const neonRows = LOGICAL.map(function (r) { return neonRow(r.dept === 'CSR' ? csr2 : r); });
  h.ctx.getDashboardNeonConn_ = function () { return fakeDeptConfigConn(neonRows); };
  const cmp = h.call('compareDeptConfigSources');
  equal(cmp.clean, false, 'a duplicated dept is never parity');
  deepEqual(JSON.parse(JSON.stringify(cmp.duplicates)), ['CSR (sheet x2)']);
  equal(cmp.compared, LOGICAL.length);
});

// ── EGC-8 (cycle 262, scan F62): the DDL is not sent with every read ─────────
test('EGC-8: the schema statements run once, not on every request; a failed read brings them back', function () {
  const ddl = [];
  let broken = false;
  const conn = function () {
    const c = fakeDeptConfigConn(LOGICAL.map(neonRow));
    const real = c.createStatement;
    c.createStatement = function () {
      const st = real();
      st.execute = function (sql) { ddl.push(sql.slice(0, 11)); return true; };
      if (broken) st.executeQuery = function () { throw new Error('column "final_dept_labels" does not exist'); };
      return st;
    };
    return c;
  };
  installNeon(conn);
  h.state.cache.clear();
  const read = function () { h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null; return h.call('neonReadDeptConfigRows_'); };
  equal(read().length, 3);
  deepEqual(ddl, ['CREATE TABL', 'ALTER TABLE']);
  equal(read().length, 3); read(); read();
  equal(ddl.length, 2, 'was: two statements, one of them an exclusive lock, on every request');
  broken = true;
  equal(read(), null, 'falls back to the sheet');
  broken = false;
  read();
  equal(ddl.length, 4, 'and the next read puts a missing column back');
  // A failed DDL never sets the flag.
  h.state.cache.clear();
  ddl.length = 0;
  const bad = function () { const c = conn(); c.createStatement = function () { return { execute: function () { throw new Error('denied'); }, close: function () {} }; }; return c; };
  h.ctx.getDashboardNeonConn_ = bad;
  equal(read(), null);
  h.ctx.getDashboardNeonConn_ = conn;
  read();
  equal(ddl.length, 2);
  // The writers still run it themselves.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'DeptConfig.gs'), 'utf8');
  equal((src.match(/^    ensureDeptConfigTable_\(conn\);/gm) || []).length, 2);
});
