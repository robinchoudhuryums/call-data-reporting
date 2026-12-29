'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

// R27: the Neon retention prune -- the storage-cap control. Pinned here:
//   (1) horizons are FLOORED, and the call-row floor sits strictly above the
//       coverage checks' maximum window, so a pruned date can never read as a
//       coverage gap;
//   (2) the plan touches exactly the six (table, action) pairs and never the
//       phones / dept / direct / escalation tables; every statement is
//       ctid-batched with a LIMIT;
//   (3) the executor keeps batching a step until a batch comes back short,
//       stops on the run budget (reported `ok`, not FAILED), treats a missing
//       table as a clean per-step skip, and isolates a throwing step;
//   (4) the outcome is OPS-8 prefix-coded, admins are emailed only on FAILED;
//   (5) the weekly handler is flag-gated and never throws; install/uninstall
//       are admin-gated and reversible.

const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'NeonRetention.gs'] });
// The engines read the calendar (WKE-1, no-weekend-email.test.js); here every day is a working day.
h.ctx.isNonWorkingDay_ = function () { return false; };
const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');

function props(extra) {
  h.state.userEmail = 'admin@x.com';
  h.state.props = Object.assign({ SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' }, extra || {});
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {} });
  return { getProperty: function (k) { return h.state.props[k] == null ? null : h.state.props[k]; } };
}

test('R27: horizons default, honor overrides, and are floored', function () {
  const d = h.call('neonRetentionSettings_', props());
  assert.deepEqual(JSON.parse(JSON.stringify(d)), { journeyDays: 90, callDays: 400, historyMonths: 25 });
  const o = h.call('neonRetentionSettings_', props({
    NEON_RETENTION_JOURNEY_DAYS: '120', NEON_RETENTION_CALL_DAYS: '500', NEON_RETENTION_HISTORY_MONTHS: '30' }));
  assert.deepEqual(JSON.parse(JSON.stringify(o)), { journeyDays: 120, callDays: 500, historyMonths: 30 });
  const f = h.call('neonRetentionSettings_', props({
    NEON_RETENTION_JOURNEY_DAYS: '5', NEON_RETENTION_CALL_DAYS: '30', NEON_RETENTION_HISTORY_MONTHS: '2' }));
  assert.deepEqual(JSON.parse(JSON.stringify(f)), { journeyDays: 30, callDays: 367, historyMonths: 25 },
    'an operator cannot set a horizon below the floors');
  const junk = h.call('neonRetentionSettings_', props({ NEON_RETENTION_CALL_DAYS: 'lots' }));
  assert.equal(junk.callDays, 400, 'unparseable -> default');
});

test('R27: the call-row floor is strictly above the coverage checks\' max window', function () {
  const floors = h.ctx.NEON_RETENTION_FLOORS_;
  ['NeonCoverage.gs', 'SheetCoverage.gs'].forEach(function (f) {
    const src = fs.readFileSync(path.join(DASH, f), 'utf8');
    const m = src.match(/days > (\d+)\)/);
    assert.ok(m, f + ' names its max window as `days > N)`');
    assert.ok(floors.callDays > Number(m[1]),
      f + ' can look back ' + m[1] + ' days; a retention floor of ' + floors.callDays
      + ' must exceed it or a pruned date reads as a coverage gap');
  });
  // OD-4: 25 months covers the INV-29 12-month trend AND its same-length INV-28
  // prior window (~24 months back) for a window ending today; 13 truncated both.
  assert.ok(floors.historyMonths >= 25);
});

test('R27 / AC-6: the plan is seven ctid-batched statements over exactly the retained tables', function () {
  const plan = h.call('neonRetentionPlan_', { journeyDays: 90, callDays: 400, historyMonths: 25 }, 5000);
  assert.deepEqual(JSON.parse(JSON.stringify(plan.map(function (s) { return s.key; }))),
    ['inbound_calls:journey', 'outbound_calls:journey', 'inbound_calls:rows',
     'outbound_calls:rows', 'direct_calls:rows', 'dqe_history:rows', 'qcd_history:rows']);
  plan.forEach(function (s) {
    assert.match(s.sql, /WHERE ctid IN \(SELECT ctid FROM \w+ WHERE .* LIMIT 5000\)$/, s.key + ' is ctid-batched');
    assert.ok(!/call_history_phones|call_history_dept|direct_call_history|escalation|coaching/.test(s.sql),
      s.key + ' must never touch the untouchable tables');
  });
  assert.match(plan[0].sql, /^UPDATE inbound_calls SET journey = NULL .*journey IS NOT NULL AND call_date < CURRENT_DATE - 90 /);
  assert.match(plan[2].sql, /^DELETE FROM inbound_calls .*call_date < CURRENT_DATE - 400 /);
  assert.match(plan[4].sql, /^DELETE FROM direct_calls .*call_date < CURRENT_DATE - 400 /, 'AC-6: the per-call direct list, the per-call horizon');
  assert.match(plan[5].sql, /^DELETE FROM dqe_history .*call_date < \(CURRENT_DATE - INTERVAL '25 months'\)::date /);
  // Operator input reaches the SQL only as integers.
  const evil = h.call('neonRetentionPlan_', { journeyDays: '90; DROP TABLE x', callDays: 400, historyMonths: 25 }, 10);
  assert.match(evil[0].sql, /CURRENT_DATE - 90 LIMIT 10\)$/);
});

// A recording conn: `counts[key]` is the sequence of update counts a step's
// batches return; `throws[key]` makes the step's first statement throw.
function conn(counts, throws) {
  const seen = [];
  return {
    seen: seen,
    createStatement: function () {
      return {
        setQueryTimeout: queryTimeout(),
        executeUpdate: function (sql) {
          seen.push(sql);
          const tk = Object.keys(throws || {}).filter(function (k) { return sql.indexOf(k) >= 0; })[0];
          if (tk) throw new Error(throws[tk]);
          const key = Object.keys(counts).filter(function (k) { return sql.indexOf(k) >= 0; })[0];
          const q = counts[key] || [];
          return q.length ? q.shift() : 0;
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

function plan(batch) {
  return h.call('neonRetentionPlan_', { journeyDays: 90, callDays: 400, historyMonths: 25 }, batch);
}

test('R27: a step keeps batching until a batch comes back short', function () {
  const c = conn({ 'SET journey = NULL WHERE ctid IN (SELECT ctid FROM inbound_calls': [3, 3, 1],
                   'DELETE FROM qcd_history': [0] });
  const res = h.call('neonRetentionExecute_', c, plan(3), { batch: 3 });
  const inb = res.steps[0];
  assert.equal(inb.rows, 7); assert.equal(inb.batches, 3); assert.equal(inb.done, true);
  assert.equal(res.steps[6].batches, 1, 'a zero first batch ends the step');
  assert.equal(res.rows, 7);
  assert.equal(res.errors.length, 0);
  assert.equal(c.seen.length, 3 + 1 + 1 + 1 + 1 + 1 + 1, 'one statement per batch, every step visited');
});

test('R27: the run budget stops batching and is reported ok (it continues next run)', function () {
  let t = 0;
  const c = conn({ 'FROM inbound_calls WHERE journey': [5, 5, 5, 5, 5] });
  const res = h.call('neonRetentionExecute_', c, plan(5),
    { batch: 5, budgetMs: 100, now: function () { t += 60; return t; } });
  assert.equal(res.budgetHit, true);
  assert.ok(res.steps[0].rows > 0 && res.steps[0].done === false, 'first step left unfinished');
  assert.equal(res.steps[1].batches, 0, 'later steps not attempted this run');
  const s = h.call('neonRetentionSummary_', { journeyDays: 90, callDays: 400, historyMonths: 25 }, res);
  assert.match(s, /^ok pruned \d+ row\(s\), budget hit/);
  assert.match(s, /inbound_calls:journey=\d+\+/, 'an unfinished step is marked with +');
});

test('R27: a not-yet-created table is a clean per-step skip; a throwing step is isolated and FAILED', function () {
  const c = conn({ 'DELETE FROM dqe_history': [2] },
    { 'outbound_calls SET journey': 'ERROR: relation "outbound_calls" does not exist',
      'DELETE FROM inbound_calls': 'deadlock detected' });
  const res = h.call('neonRetentionExecute_', c, plan(5), { batch: 5 });
  assert.equal(res.steps[1].skipped, 'table not created yet');
  assert.equal(res.steps[2].error, 'deadlock detected');
  assert.equal(res.steps[5].rows, 2, 'steps after the throw still run');
  assert.deepEqual(JSON.parse(JSON.stringify(res.errors)), ['inbound_calls:rows: deadlock detected']);
  const s = h.call('neonRetentionSummary_', { journeyDays: 90, callDays: 400, historyMonths: 25 }, res);
  assert.match(s, /^FAILED 1 step\(s\) threw/);
  assert.match(s, /outbound_calls:journey=n\/a/);
  assert.match(s, /inbound_calls:rows=ERR/);
});

// ENG-2: the per-call steps now wait on a healthy Neon backup, so the default
// fixture carries one (a clean run yesterday); the ENG-2 tests below vary it.
function healthyBackup() {
  return { NEON_BACKUP_LAST: new Date(Date.now() - 86400000).toISOString(),
           NEON_BACKUP_LAST_RESULT: 'ok | escalations ok (1KB) | inbound_calls ok (1 month file(s) written, 3 closed skipped) | 9ms' };
}

function runWith(counts, throws, backupProps) {
  props(backupProps === undefined ? healthyBackup() : backupProps);
  const mails = [];
  h.ctx.MailApp = { sendEmail: function (m) { mails.push(m); } };
  h.ctx.getDashboardNeonConn_ = function () { return conn(counts, throws); };
  return mails;
}

test('R27: runNeonRetentionPrune is admin-gated, records the OPS-8 outcome, emails only on FAILED', function () {
  const mails = runWith({ 'DELETE FROM qcd_history': [4] });
  const out = h.call('runNeonRetentionPrune');
  assert.equal(out.rows, 4);
  assert.match(h.state.props.NEON_RETENTION_LAST_RESULT, /^ok pruned 4 row\(s\)/);
  assert.ok(h.state.props.NEON_RETENTION_LAST);
  assert.equal(mails.length, 0, 'a clean run is silent');

  const mails2 = runWith({}, { 'DELETE FROM dqe_history': 'boom' });
  h.call('runNeonRetentionPrune');
  assert.match(h.state.props.NEON_RETENTION_LAST_RESULT, /^FAILED /);
  assert.equal(mails2.length, 1);
  assert.match(mails2[0].subject, /Neon retention prune FAILED/);

  h.ctx.getDashboardNeonConn_ = function () { return null; };
  const sk = h.call('runNeonRetentionPrune');
  assert.equal(sk.skipped, true);
  assert.match(h.state.props.NEON_RETENTION_LAST_RESULT, /^skipped \(Neon unreachable/);

  h.state.userEmail = 'stranger@x.com';
  assert.throws(function () { h.call('runNeonRetentionPrune'); }, /admin/i);
});

test('R27: the weekly handler NO-OPS when the flag is off, runs when on, never throws', function () {
  runWith({ 'DELETE FROM qcd_history': [1] });
  delete h.state.props.NEON_RETENTION_LAST_RESULT;
  h.call('runNeonRetentionWeekly_');
  assert.ok(!('NEON_RETENTION_LAST_RESULT' in h.state.props), 'installed-but-disabled must do nothing');
  h.state.props.NEON_RETENTION_ENABLED = 'true';
  h.call('runNeonRetentionWeekly_');
  assert.match(h.state.props.NEON_RETENTION_LAST_RESULT, /^ok pruned 1 /);
  h.ctx.getDashboardNeonConn_ = function () { throw new Error('connect exploded'); };
  assert.doesNotThrow(function () { h.call('runNeonRetentionWeekly_'); });
  assert.match(h.state.props.NEON_RETENTION_LAST_RESULT, /^FAILED connect exploded/);
});

test('ENG-2: neonRetentionBackupGate_ holds the per-call prune unless the backup is recent and clean', function () {
  const now = Date.parse('2026-10-04T08:00:00Z');
  function gate(extra) {
    const store = Object.assign({}, extra);
    return h.call('neonRetentionBackupGate_', { getProperty: function (k) { return store[k] || null; } }, now);
  }
  assert.match(gate({}), /no Neon backup has run/);
  assert.equal(gate({ NEON_BACKUP_LAST: '2026-10-03T11:00:00Z', NEON_BACKUP_LAST_RESULT: 'ok | x' }), null);
  assert.equal(gate({ NEON_BACKUP_LAST: '2026-09-26T11:00:00Z', NEON_BACKUP_LAST_RESULT: 'ok | x' }), null,
    'one missed Saturday does not hold the prune');
  assert.match(gate({ NEON_BACKUP_LAST: '2026-09-12T11:00:00Z', NEON_BACKUP_LAST_RESULT: 'ok | x' }), /ran 21 days ago/);
  assert.match(gate({ NEON_BACKUP_LAST: '2026-10-03T11:00:00Z', NEON_BACKUP_LAST_RESULT: 'FAILED | inbound_calls FAILED: x' }),
    /did not finish clean/);
  assert.match(gate({ NEON_BACKUP_LAST: '2026-10-03T11:00:00Z', NEON_BACKUP_LAST_RESULT: 'skipped (Neon unreachable/unconfigured)' }),
    /did not finish clean/);
  assert.match(gate({ NEON_BACKUP_LAST: 'garbage', NEON_BACKUP_LAST_RESULT: 'ok' }), /unreadable/);
  assert.equal(gate({ NEON_RETENTION_WITHOUT_BACKUP: 'true' }), null, 'explicit operator opt-out');
});

test('ENG-2: with no healthy backup the run prunes ONLY the sheet-primary tables and reads PARTIAL', function () {
  const mails = runWith({ 'DELETE FROM qcd_history': [4], 'DELETE FROM inbound_calls': [9] }, null, {});
  const out = h.call('runNeonRetentionPrune');
  const touched = out.steps.map(function (s) { return s.key; });
  assert.deepEqual(JSON.parse(JSON.stringify(touched)), ['dqe_history:rows', 'qcd_history:rows']);
  assert.equal(out.rows, 4, 'the per-call DELETE never ran');
  assert.match(out.heldPerCall, /no Neon backup has run/);
  const res = h.state.props.NEON_RETENTION_LAST_RESULT;
  assert.match(res, /^PARTIAL per-call prune HELD -- no Neon backup has run/);
  assert.match(res, /NEON_RETENTION_WITHOUT_BACKUP=true/);
  assert.equal(mails.length, 0, 'a hold is a Health-row warning, not an email');
  // The Health classifier must read the hold as bad (a green row would hide it).
  const sh = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'DeptConfig.gs', 'SystemHealth.gs'] });
  assert.equal(sh.call('healthOutcomeIsBad_', res), true);

  // Opt-out: every step runs again.
  runWith({ 'DELETE FROM inbound_calls': [9] }, null, { NEON_RETENTION_WITHOUT_BACKUP: 'true' });
  const out2 = h.call('runNeonRetentionPrune');
  assert.equal(out2.steps.length, 7);   // AC-6: + direct_calls:rows
  assert.match(h.state.props.NEON_RETENTION_LAST_RESULT, /^ok pruned 9 row\(s\)/);
});

test('R27: install/uninstall are admin-gated and fully reversible', function () {
  props();
  const made = [];
  h.ctx.ScriptApp = {
    WeekDay: { SUNDAY: 'SUN' },
    getProjectTriggers: function () { return made.slice(); },
    deleteTrigger: function (t) { made.splice(made.indexOf(t), 1); },
    newTrigger: function (fn) {
      const t = { getHandlerFunction: function () { return fn; } };
      const b = { timeBased: function () { return b; }, onWeekDay: function (d) { b.day = d; return b; },
                  atHour: function () { return b; },
                  create: function () { made.push(t); return t; } };
      return b;
    },
  };
  const on = h.call('installNeonRetentionTrigger');
  assert.equal(on.enabled, true); assert.equal(on.installed, true);
  assert.equal(on.settings.callDays, 400);
  assert.equal(h.state.props.NEON_RETENTION_ENABLED, 'true');
  const off = h.call('uninstallNeonRetentionTrigger');
  assert.equal(off.enabled, false); assert.equal(off.installed, false);
  assert.ok(!('NEON_RETENTION_ENABLED' in h.state.props));
  h.state.userEmail = 'stranger@x.com';
  assert.throws(function () { h.call('installNeonRetentionTrigger'); }, /admin/i);
});

// ── Storage by table (the Health page's third capacity row) ─────────────────
// One round trip, one getString, largest-first; the verdict is PURE and
// informational without a declared cap (the egress rule), warn at 80% with one.

function storageConn(json, seen) {
  return {
    createStatement: function () {
      return {
        setQueryTimeout: queryTimeout(function (s) { seen.timeout = s; }),
        executeQuery: function (sql) {
          seen.sql.push(sql);
          let consumed = false;
          return {
            next: function () { if (consumed) return false; consumed = true; return true; },
            getString: function (col) { seen.cols.push(col); return json; },
            close: function () {},
          };
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

test('storage: neonStorageByTable_ is ONE json round-trip over the public tables, largest first', function () {
  const seen = { sql: [], cols: [], timeout: 0 };
  const json = JSON.stringify({ db: 300 * 1024 * 1024, tables: [
    { t: 'dqe_history', b: 10 * 1024 * 1024 },        // deliberately out of order
    { t: 'inbound_calls', b: 120 * 1024 * 1024 },
    { t: '', b: 5 },                                    // a nameless entry is dropped
    { t: 'outbound_calls', b: 80 * 1024 * 1024 },
  ] });
  const r = h.call('neonStorageByTable_', storageConn(json, seen));
  assert.equal(seen.sql.length, 1, 'one statement');
  assert.equal(seen.cols.length, 1, 'one getString -- never per-row iteration');
  assert.match(seen.sql[0], /pg_database_size\(current_database\(\)\)/);
  assert.match(seen.sql[0], /pg_total_relation_size\(c\.oid\)/, 'heap + indexes + TOAST, not the heap alone');
  assert.match(seen.sql[0], /nspname = 'public'/);
  assert.match(seen.sql[0], /relkind IN \('r', 'p'\)/);
  assert.match(seen.sql[0], /ORDER BY pg_total_relation_size\(c\.oid\) DESC/);
  assert.ok(seen.timeout > 0, 'the statement is time-bounded (setQueryTimeout, never a URL property)');
  assert.equal(r.dbBytes, 300 * 1024 * 1024);
  assert.deepEqual(JSON.parse(JSON.stringify(r.tables.map(function (t) { return t.table; }))),
    ['inbound_calls', 'outbound_calls', 'dqe_history']);
  // An empty database (or a driver returning no row) is a zero reading, not a throw.
  const seen2 = { sql: [], cols: [], timeout: 0 };
  const empty = h.call('neonStorageByTable_', storageConn('{"db":0,"tables":[]}', seen2));
  assert.equal(empty.dbBytes, 0); assert.equal(empty.tables.length, 0);
});

test('storage: neonStorageByTable_ lets a JDBC error propagate (the probe-failed branch, never a fake zero)', function () {
  const bad = { createStatement: function () { return {
    setQueryTimeout: queryTimeout(), close: function () {},
    executeQuery: function () { throw new Error('connection reset'); },
  }; }, close: function () {} };
  assert.throws(function () { h.call('neonStorageByTable_', bad); }, /connection reset/);
});

test('storage: the verdict is informational without a cap, ok/warn at 80% with one, top 5 tables named', function () {
  const MB = 1024 * 1024;
  const tables = ['a', 'b', 'c', 'd', 'e', 'f'].map(function (n, i) { return { table: 't_' + n, bytes: (60 - i * 10) * MB }; });
  const reading = { dbBytes: 400 * MB, tables: tables };
  const none = h.call('neonStorageVerdict_', reading, 0);
  assert.equal(none.status, 'muted');
  assert.match(none.value, /^400 MB on disk · top: t_a 60 MB, t_b 50 MB, t_c 40 MB, t_d 30 MB, t_e 20 MB$/);
  assert.ok(none.value.indexOf('t_f') === -1, 'top list is capped at five');
  assert.match(none.hint, /Set the NEON_STORAGE_CAP_MB/);
  assert.match(none.hint, /FLOOR/);
  assert.match(none.hint, /TRUNCATE or VACUUM FULL/, 'says why a prune does not move the figure');
  assert.match(none.hint, /Operator State #57/);

  const ok = h.call('neonStorageVerdict_', reading, 512);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.pct, 78);
  assert.match(ok.value, /^400 MB on disk — 78% of the 512 MB cap · top: /);
  assert.match(ok.hint, /^Warns at 80% of NEON_STORAGE_CAP_MB/);

  const warn = h.call('neonStorageVerdict_', reading, 500);   // 80% exactly
  assert.equal(warn.status, 'warn');
  assert.match(warn.hint, /^Near the cap: at 100% every Neon WRITE fails/);
  assert.match(warn.hint, /Operator State #57/);

  // Unset / junk cap reads as no cap; a reading with no tables still renders.
  assert.equal(h.call('neonStorageVerdict_', { dbBytes: 0, tables: [] }, 'junk').status, 'muted');
  assert.equal(h.call('neonStorageVerdict_', { dbBytes: 0, tables: [] }, 'junk').value, '0 MB on disk');
});

// ── RH-1 / RH-2 (broad-scan 2026-11-24, scans F3 / F4) ──────────────────────
// INV-69: a retention floor must exceed the longest read window over a table
// -- or the reader says what lies past it. `journey` is cleared after
// journeyDays (floor 30) while the readers that aggregate it read up to a year
// plus a prior window, so they disclose instead.
test('RH-1: neonJourneyHeldFromIso_ -- empty until a prune is armed or has run, then UTC today minus journeyDays', function () {
  const NOW = Date.UTC(2026, 10, 25, 3, 0, 0);   // 03:00 UTC = the prior evening in Chicago: UTC decides, as Neon's CURRENT_DATE does
  const held = function (props) { h.state.props = props; return h.call('neonJourneyHeldFromIso_', null, NOW); };
  try {
    assert.equal(held({}), '', 'no prune armed and none has run: nothing was cleared');
    assert.equal(held({ NEON_RETENTION_ENABLED: 'true' }), '2026-08-27', 'default 90 days');
    assert.equal(held({ NEON_RETENTION_LAST: '2026-11-23T09:00:00Z' }), '2026-08-27', 'a prune that ran once still bounds the data');
    assert.equal(held({ NEON_RETENTION_ENABLED: 'true', NEON_RETENTION_JOURNEY_DAYS: '10' }), '2026-10-26', 'the 30-day floor holds');
  } finally { h.state.props = {}; }
});

test('RH-1: every dashboard reader of the stored journey discloses the horizon, or is listed with its reason', function () {
  const REASON = {
    'AgentDay.gs': 'its fidelity tiers + meta.degradedReason state each horizon (6d design)',
    'AgentHome.gs': 'a missed ring\'s wait / ring time is left out, never guessed, where no journey is held',
    'OutboundReport.gs': 'the journey reads are the editor-run research probes (#64 / #65 / #79), not a report',
    'NeonRetention.gs': 'the prune itself',
  };
  // G4 (cycle 261 E2): + a row-level read of `.journey` -- a to_jsonb(row)
  // reader (CallerLookup) names no journey column in its SQL and slipped past.
  const reads = /c\.journey|journey LIKE|journey::json|'c\.journey'|SELECT[^"\n]*\bjourney\b|\b(?:r|row|rec|call)\.journey\b/;
  fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); }).forEach(function (f) {
    const src = fs.readFileSync(path.join(DASH, f), 'utf8');
    if (!reads.test(src) || REASON[f]) return;
    assert.ok(/neonJourneyHeldFromIso_\(|journeyPrunedMeta_\(/.test(src),
      f + ' reads the stored journey without saying what lies past the retention horizon (RH-1, INV-69)');
  });
});

test('RH-1 / RH-2: the Inbound report says what its read reaches that the data no longer holds', function () {
  const ib = loadGas({ files: ['Config.gs', 'Util.gs', 'NeonRetention.gs', 'InboundReport.gs'] });
  const notes = function (pf, pt, cov, held) { return JSON.parse(JSON.stringify(ib.call('inboundRetentionNotes_', pf, pt, cov, held))); };
  assert.deepEqual(notes('2026-10-01', '2026-10-31', '2026-07-10', ''), { notes: [], journeyHeldFrom: '', priorBeforeCapture: '' });
  const j = notes('2026-08-01', '2026-08-31', '2026-07-10', '2026-08-27');
  assert.equal(j.journeyHeldFrom, '2026-08-27');
  assert.match(j.notes[0], /before 2026-08-27 the two transfer figures .* may be counted the older way/);
  const c = notes('2026-06-01', '2026-06-30', '2026-07-10', '');
  assert.equal(c.priorBeforeCapture, '2026-07-10');
  assert.match(c.notes[0], /No comparison: the prior period \(2026-06-01 to 2026-06-30\) starts before the inbound records begin \(2026-07-10\)/);
  // The payload drops the prior KPIs in that case; the page and the email draw no change.
  const src = fs.readFileSync(path.join(DASH, 'InboundReport.gs'), 'utf8');
  assert.match(src, /if \(retention\.priorBeforeCapture\) kpisPrior = null;/);
  assert.match(src, /function inboundEmailDelta_\(cur, prev, goodUp\) \{\n  if \(prev === undefined \|\| prev === null\) return '';/);
  const client = fs.readFileSync(path.join(DASH, 'script-9-inbound-direct.html'), 'utf8');
  assert.match(client, /function inboundDelta_\(cur, prev, valence, isPp\) \{[\s\S]{0,200}if \(prev === undefined \|\| prev === null\) return '';/);
  assert.match(client, /inboundRetentionNoteUpsert_\(\(data && data\.meta && data\.meta\.retentionNotes\) \|\| null\)/);
});

test('RH-1: Transfer retries and the partial-day suggestions start their read at the journey horizon', function () {
  const NOW = Date.now();
  const { rosterGrid } = require('../harness/fixtures');
  const tr = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'DeptConfig.gs', 'NeonRetention.gs', 'TransferRetries.gs'] });
  tr.state.props = { ADMIN_EMAILS: 'admin@x.com', SPREADSHEET_ID: 'fake', NEON_RETENTION_ENABLED: 'true', NEON_RETENTION_JOURNEY_DAYS: '30' };
  tr.state.userEmail = 'admin@x.com';
  tr.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 101'] }) } });
  const heldIso = tr.call('neonJourneyHeldFromIso_', null, NOW);
  const day = function (n) { const d = new Date(heldIso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  let asked = null;
  tr.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
  tr.ctx.trFetchJourneyRows_ = function (c, f, t) { asked = [f, t]; return []; };
  tr.ctx.trAvailAttacher_ = function () { return null; };
  const out = JSON.parse(JSON.stringify(tr.call('getTransferRetries', { from: day(-40), to: day(5) })));
  assert.deepEqual(asked, [heldIso, day(5)], 'the read starts at the horizon');
  assert.equal(out.meta.from, heldIso);
  assert.equal(out.meta.fromAsked, day(-40));
  assert.equal(out.meta.journeyHorizonDays, 30);
  asked = null;
  const gone = JSON.parse(JSON.stringify(tr.call('getTransferRetries', { from: day(-50), to: day(-40) })));
  assert.equal(asked, null, 'a window wholly past the horizon reads nothing');
  assert.equal(gone.meta.journeyHeldFrom, heldIso);
  assert.equal(gone.summary.cases, 0);
  const src = fs.readFileSync(path.join(DASH, 'PartialDays.gs'), 'utf8');
  assert.match(src, /if \(journeyHeldFrom\) from = journeyHeldFrom;\s*\n\s*const base = \{ department: dept, from: from,/,
    'the suggestion look-back starts at the horizon before the spans are read');
});
