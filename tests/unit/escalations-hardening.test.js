'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Batch-5 Escalations hardening: the F-44 occurred_at validator and the
// F-45 row-level access gate. Both are pure -- no Neon / sheet doubles.

// Util.gs supplies assertManagerOrAdmin_ (the Phase A agent-role allowlist
// the escalation entry points now call).
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'EmailKit.gs', 'Escalations.gs'] });   // Config.gs: sendAppEmail_ (R28)

test('F-44: escCleanDateTime_ accepts the documented shapes only', function () {
  const f = h.fn('escCleanDateTime_');
  // Valid: bare ISO date, datetime-local (T), space-separated, with seconds.
  assert.equal(f('2026-01-05'), '2026-01-05');
  assert.equal(f('2026-01-05T14:30'), '2026-01-05T14:30');
  assert.equal(f('2026-01-05 14:30'), '2026-01-05 14:30');
  assert.equal(f('2026-01-05T14:30:59'), '2026-01-05T14:30:59');
  assert.equal(f('  2026-01-05T14:30  '), '2026-01-05T14:30'); // trimmed
  // Blank / null -> '' (stored NULL via NULLIF).
  assert.equal(f(''), '');
  assert.equal(f(null), '');
  assert.equal(f('   '), '');
});

test('F-44: out-of-range fields and trailing garbage return "" (stored NULL), not a Postgres throw', function () {
  const f = h.fn('escCleanDateTime_');
  // The old regex was unanchored at the end: these all "passed" validation
  // and died later in the ::timestamptz cast as an opaque save error.
  assert.equal(f('2026-01-01T99:99'), '');       // hour/min out of range
  assert.equal(f('2026-01-01junk'), '');         // trailing garbage
  assert.equal(f('2026-13-01'), '');             // month 13
  assert.equal(f('2026-00-10'), '');             // month 0
  assert.equal(f('2026-01-32'), '');             // day 32
  assert.equal(f('2026-01-05T14:30:60'), '');    // second 60
  assert.equal(f('2026-01-05T24:00'), '');       // hour 24
  // L6: impossible calendar dates (day in 1-31 but not real for the month)
  // must also store NULL, not reach Postgres.
  assert.equal(f('2026-02-31'), '');             // Feb 31
  assert.equal(f('2026-04-31'), '');             // Apr has 30 days
  assert.equal(f('2026-02-29'), '');             // 2026 is not a leap year
  assert.equal(f('2024-02-29'), '2024-02-29');   // 2024 IS a leap year -> valid
  assert.equal(f('not a date'), '');
  assert.equal(f('01/05/2026'), '');             // wrong shape entirely
});

test('F-45: escAssertRowAccess_ pins managers to the row\'s stored dept', function () {
  const f = h.fn('escAssertRowAccess_');
  const mgr = { role: 'manager', department: 'CSR' };
  assert.doesNotThrow(function () { f(mgr, 'CSR'); });
  assert.throws(function () { f(mgr, 'Sales'); }, /Escalation not found/);
  // Exact match only -- no case folding (matches the dashboard convention).
  assert.throws(function () { f(mgr, 'csr'); }, /Escalation not found/);
});

test('F-45: admins pass for ANY stored dept, including one no longer on the roster', function () {
  const f = h.fn('escAssertRowAccess_');
  const admin = { role: 'admin', department: null };
  // The reason the row gate is NOT assertDeptAccess_: a row whose stored
  // dept was renamed/retired after it was written must stay reachable by
  // admins, or it becomes permanently unresolvable.
  assert.doesNotThrow(function () { f(admin, 'CSR'); });
  assert.doesNotThrow(function () { f(admin, 'Renamed Legacy Dept'); });
  assert.doesNotThrow(function () { f(admin, null); });
});

test('R8-4: an ALL-departments manager (allDepts) passes the row gate for ANY dept', function () {
  const f = h.fn('escAssertRowAccess_');
  // resolveUser_'s ALL-sentinel shape: role manager, department null,
  // allDepts true. Pre-fix `rowDept !== null` threw on EVERY row -- the
  // role could see all-dept lists but act on nothing, and activity
  // timelines rendered silently blank via the L9 not-found shape.
  const allMgr = { role: 'manager', department: null, allDepts: true };
  assert.doesNotThrow(function () { f(allMgr, 'CSR'); });
  assert.doesNotThrow(function () { f(allMgr, 'Sales'); });
  // Like admins, entitled even to rows whose stored dept was renamed.
  assert.doesNotThrow(function () { f(allMgr, 'Renamed Legacy Dept'); });
  // A single-dept manager with allDepts explicitly false stays pinned.
  assert.throws(function () {
    f({ role: 'manager', department: 'CSR', allDepts: false }, 'Sales');
  }, /Escalation not found/);
});

test('Tier C: a multi-dept manager passes the row gate for any assigned dept', function () {
  const f = h.fn('escAssertRowAccess_');
  const multi = { role: 'manager', department: 'CSR', allDepts: false, departments: ['CSR', 'Sales'] };
  assert.doesNotThrow(function () { f(multi, 'CSR'); });
  assert.doesNotThrow(function () { f(multi, 'Sales'); });
  assert.throws(function () { f(multi, 'Power'); }, /Escalation not found/);
});

test('F-45: unauthenticated / role-none callers are refused outright', function () {
  const f = h.fn('escAssertRowAccess_');
  assert.throws(function () { f(null, 'CSR'); }, /Not authorized\./);
  assert.throws(function () { f({ role: 'none' }, 'CSR'); }, /Not authorized\./);
});

// -- Phase 2: external-submission review verbs --------------------------------

// Fake JDBC conn: escRowFull_/escRowMeta_ SELECTs return `row`; every other
// prepared statement records its SQL + bound params into `log.writes`.
function reviewConn(row, log) {
  return {
    createStatement: function () { return { execute: function () {}, close: function () {} }; },
    prepareStatement: function (sql) {
      const params = [];
      return {
        setString: function (i, v) { params[i - 1] = v; },
        executeQuery: function () {
          let done = false;
          // ESC-L1/L2 group queries answer from the row's group fixture:
          // escGroupHasDept_ -> row.groupHit, escGroupActiveOthers_ ->
          // row.activeOthers, escGroupSize_ -> row.groupSize, escGroupDepts_ ->
          // row.groupDepts; every query is logged for the read-side pins.
          log.reads = (log.reads || []).concat([{ sql: sql, params: params.slice() }]);
          const isGroup = sql.indexOf('WHERE group_id = ?') !== -1;
          if (isGroup) log.groupProbes = (log.groupProbes || []).concat([params.slice()]);
          // ESC-D3: escGroupNotPendingDepts_ answers from row.notPending
          // ([[dept, status], ...]); absent = every sibling pending.
          if (isGroup && sql.indexOf('SELECT department, status FROM') === 0) {
            const np = (row && row.notPending) || [];
            let k = -1;
            return { next: function () { return ++k < np.length; },
              getString: function (c) { return c === 'department' ? np[k][0] : np[k][1]; }, close: function () {} };
          }
          // ESC-D8: escGroupIds_ answers from row.groupIds.
          if (isGroup && sql.indexOf('SELECT id FROM') === 0) {
            const gi = (row && row.groupIds) || [];
            let g = -1;
            return { next: function () { return ++g < gi.length; },
              getString: function () { return gi[g]; }, close: function () {} };
          }
          if (isGroup && sql.indexOf('SELECT department FROM') === 0) {
            const ds = (row && row.groupDepts) || [];
            let i = -1;
            return { next: function () { return ++i < ds.length; },
              getString: function () { return ds[i]; }, close: function () {} };
          }
          let n = row && row.n;
          if (isGroup && sql.indexOf('SELECT count(*)') === 0) {
            n = sql.indexOf("status <> 'removed'") !== -1 ? (row.activeOthers || 0) : (row.groupSize || 0);
          }
          const hit = !isGroup ? !!row
            : sql.indexOf('SELECT count(*)') === 0 ? true
            : !!(row && row.groupHit);
          return {
            next: function () { if (done) return false; done = true; return hit; },
            getString: function (col) {
              const map = { status: row.status, department: row.department,
                caller: row.caller, patient_name: row.patientName, trx: row.trx,
                area: row.area, reason: row.reason, source: row.source, n: n,
                group_id: row.groupId, j: row.j, status_before_removal: row.statusBeforeRemoval };
              // ESC-L3: escGroupHasDept_ reads the SIBLING's status.
              if (isGroup && sql.indexOf('SELECT status FROM') === 0 && row.groupHitStatus) map.status = row.groupHitStatus;
              return map[col] == null ? null : map[col];
            },
            close: function () {},
          };
        },
        execute: function () { log.writes.push({ sql: sql, params: params.slice() }); return true; },
        close: function () {},
      };
    },
    setAutoCommit: function () {},
    commit: function () { log.commits = (log.commits || 0) + 1; },
    rollback: function () { log.rollbacks = (log.rollbacks || 0) + 1; },
    close: function () {},
  };
}

function installReview(user, row, log) {
  h.ctx.resolveUser_ = function () { return user; };
  h.ctx.getDashboardNeonConn_ = function () { return reviewConn(row, log); };
  h.state.userEmail = user.email || 'mgr@x.com';
}

test('Phase 2: approve promotes a pending_review row to pending with NORMALIZED fields', function () {
  const log = { writes: [] };
  const longCaller = new Array(5000).join('x');   // over the 4000 cap
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending_review', department: 'CSR', caller: '  ' + longCaller,
      patientName: ' Pat ', trx: 'T1', area: '', reason: '  needs a callback  ',
      source: 'team-tools' }, log);
  const res = h.call('approveEscalation', { id: 'e1' });
  assert.equal(res.id, 'e1');
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.ok(upd, 'primary UPDATE ran');
  assert.equal(upd.params[0], 'pending');                 // promoted
  assert.equal(upd.params[1].length, 4000, 'caller capped at ESC_MAX_TEXT');
  assert.equal(upd.params[2], 'Pat', 'trimmed');
  assert.equal(upd.params[5], 'needs a callback');        // reason normalized
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.ok(act, 'activity row written in the same txn');
  assert.equal(act.params[2], 'approved');
  assert.equal(log.commits, 1, 'one commit (atomic)');
});

test('Phase 2: approve is pending_review-ONLY and per-dept gated', function () {
  const log = { writes: [] };
  // Wrong status: a normal pending row cannot be "approved".
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('approveEscalation', { id: 'e1' }); },
    /Only a pending-review submission/);
  // Wrong dept: the row gate (escAssertRowAccess_) refuses, nothing written.
  installReview({ role: 'manager', department: 'Sales', email: 'mgr@x.com' },
    { status: 'pending_review', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('approveEscalation', { id: 'e1' }); },
    /Escalation not found/);
  assert.equal(log.writes.length, 0, 'no writes on refusal');
});

test('SEC-5: a cross-dept manager gets the SAME answer for a foreign id as for a missing one, on every row verb', function () {
  const mgr = { role: 'manager', department: 'Sales', departments: ['Sales'], email: 'mgr@x.com' };
  const verbs = [
    ['resolveEscalation', { resolution: 'done' }, 'pending'],
    ['reopenEscalation', { reason: 'again' }, 'resolved'],
    ['startEscalation', {}, 'pending'],
    ['approveEscalation', {}, 'pending_review'],
    ['rejectEscalation', { reason: 'no' }, 'pending_review'],
    ['updateEscalationComment', { comments: 'c' }, 'pending'],
  ];
  verbs.forEach(function (v) {
    const msg = function (row) {
      const log = { writes: [] };
      installReview(mgr, row, log);
      try { h.call(v[0], Object.assign({ id: 'e1' }, v[1])); } catch (e) { assert.equal(log.writes.length, 0); return e.message; }
      return 'no throw';
    };
    const foreign = msg({ status: v[2], department: 'CSR', reason: 'r' });
    const missing = msg(null);
    assert.equal(foreign, missing, v[0] + ': no existence oracle');
    assert.match(foreign, /Escalation not found/, v[0]);
  });
});

test('Phase 2: a submission with an empty reason cannot be approved (untrusted-input boundary)', function () {
  const log = { writes: [] };
  installReview({ role: 'admin', department: null, email: 'admin@x.com' },
    { status: 'pending_review', department: 'CSR', reason: '   ', source: 'team-tools' }, log);
  assert.throws(function () { h.call('approveEscalation', { id: 'e1' }); },
    /no reason text/);
  assert.equal(log.writes.length, 0);
});

test('Phase 2: reject requires a reason, is pending_review-only, retains the row', function () {
  const log = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending_review', department: 'CSR', reason: 'r', source: 'team-tools' }, log);
  assert.throws(function () { h.call('rejectEscalation', { id: 'e1' }); },
    /reason for rejecting is required/);
  const res = h.call('rejectEscalation', { id: 'e1', reason: 'duplicate of e0' });
  assert.equal(res.id, 'e1');
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.equal(upd.params[0], 'rejected');
  assert.ok(upd.sql.indexOf('DELETE') === -1, 'row retained, never deleted');
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(act.params[2], 'rejected');
  assert.equal(act.params[4], 'duplicate of e0', 'reason lands in the trail');
  // A resolved row cannot be rejected.
  installReview({ role: 'admin', department: null, email: 'a@x.com' },
    { status: 'resolved', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('rejectEscalation', { id: 'e1', reason: 'x' }); },
    /Only a pending-review submission/);
});

test('Phase 2: escNormalizeReviewFields_ is the same escClean_ the create path uses', function () {
  const out = h.call('escNormalizeReviewFields_', {
    caller: '  a  ', patientName: null, trx: 'T', area: undefined,
    reason: '  why  ',
  });
  assert.equal(out.caller, 'a');
  assert.equal(out.patientName, '');
  assert.equal(out.reason, 'why');
});

test('NEO-1: resolveEscalation is PENDING-only -- pending_review and rejected rows are refused', function () {
  // The pre-fix guard was "not already resolved", which let a manager (a)
  // resolve an un-reviewed external submission WITHOUT passing
  // approveEscalation's trust boundary, and (b) walk a terminal rejected
  // row back into the worklist via resolve -> reopen.
  const log = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending_review', department: 'CSR', reason: 'r', source: 'team-tools' }, log);
  assert.throws(function () {
    h.call('resolveEscalation', { id: 'e1', resolution: 'called them back' });
  }, /awaiting review/);
  assert.equal(log.writes.length, 0, 'no writes on a pending_review refusal');

  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'rejected', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () {
    h.call('resolveEscalation', { id: 'e1', resolution: 'called them back' });
    // C6 widened the fallback message to "pending or in-progress" (an
    // in_progress row now resolves); rejected/pending_review are still refused.
  }, /Only a pending or in-progress escalation can be resolved/);
  assert.equal(log.writes.length, 0, 'no writes on a rejected refusal');

  // Resolved keeps its dedicated reopen-first message (F-43 unchanged).
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'resolved', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () {
    h.call('resolveEscalation', { id: 'e1', resolution: 'x' });
  }, /already resolved.*Reopen it first/);
  assert.equal(log.writes.length, 0);

  // A genuinely pending row still resolves, with its activity row.
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  const res = h.call('resolveEscalation', { id: 'e1', resolution: 'called them back' });
  assert.equal(res.id, 'e1');
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.equal(upd.params[0], 'resolved');
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(act.params[2], 'resolved');
});

test('C6: startEscalation promotes pending -> in_progress with a "started" activity row; pending-only', function () {
  const log = { writes: [] };
  // A pending row starts, writing status=in_progress + a 'started' activity
  // entry (the actor is the owner). Reuses the exact write/txn template.
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  const res = h.call('startEscalation', { id: 'e1', note: 'on it' });
  assert.equal(res.id, 'e1');
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations SET status') === 0; })[0];
  assert.equal(upd.params[0], 'in_progress');
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(act.params[2], 'started');

  // Already in progress -> refused, no writes.
  const log2 = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'in_progress', department: 'CSR', reason: 'r' }, log2);
  assert.throws(function () { h.call('startEscalation', { id: 'e1' }); }, /already in progress/);
  assert.equal(log2.writes.length, 0);

  // A pending_review row can't be started (must be approved first).
  const log3 = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending_review', department: 'CSR', reason: 'r', source: 'team-tools' }, log3);
  assert.throws(function () { h.call('startEscalation', { id: 'e1' }); }, /Only a pending escalation can be started/);
  assert.equal(log3.writes.length, 0);

  // Cross-dept manager is refused by the row gate (no writes).
  const log4 = { writes: [] };
  installReview({ role: 'manager', department: 'Sales', email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log4);
  assert.throws(function () { h.call('startEscalation', { id: 'e1' }); }, /Escalation not found/);
  assert.equal(log4.writes.length, 0);
});

test('C6: resolveEscalation accepts an in_progress row (worklist completion)', function () {
  const log = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'in_progress', department: 'CSR', reason: 'r' }, log);
  const res = h.call('resolveEscalation', { id: 'e1', resolution: 'handled it' });
  assert.equal(res.id, 'e1');
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.equal(upd.params[0], 'resolved');
});

test('NEO-2: comments are worklist-only, required non-empty, and resolve preserves an existing comment', function () {
  const log = { writes: [] };
  // Empty comment refused (used to silently NULL the row's comment).
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('updateEscalationComment', { id: 'e1', comments: '   ' }); },
    /comment is required/);
  assert.equal(log.writes.length, 0);

  // pending_review is immutable external input until the review boundary runs.
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending_review', department: 'CSR', reason: 'r', source: 'team-tools' }, log);
  assert.throws(function () { h.call('updateEscalationComment', { id: 'e1', comments: 'note' }); },
    /awaiting review/);
  assert.equal(log.writes.length, 0);

  // rejected is terminal.
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'rejected', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('updateEscalationComment', { id: 'e1', comments: 'note' }); },
    /rejected.*cannot be annotated/);

  // pending + resolved rows accept comments.
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  h.call('updateEscalationComment', { id: 'e1', comments: 'call them back tomorrow' });
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations SET comments') === 0; })[0];
  assert.ok(upd, 'comment update executed');
  assert.equal(upd.params[0], 'call them back tomorrow');

  // Resolve with a BLANK comment keeps the row's existing comment (COALESCE).
  const log2 = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log2);
  h.call('resolveEscalation', { id: 'e1', resolution: 'handled' });
  const res = log2.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations SET status') === 0; })[0];
  assert.ok(/COALESCE\(NULLIF\(\?, ''\), comments\)/.test(res.sql),
    'blank resolve comment preserves the stored one instead of NULLing it');
});

// ── Gap #3: count-only pending-review ping (escPendingReviewPing_) ───────────
function pingConn(state) {
  return {
    createStatement: function () {
      return {
        executeQuery: function () {
          let done = false;
          return {
            next: function () { if (done) return false; done = true; return true; },
            getString: function () { return state.baselineMax; },
            close: function () {},
          };
        },
        close: function () {},
      };
    },
    prepareStatement: function () {
      return {
        setString: function (i, v) { state.boundWatermark = v; },
        executeQuery: function () {
          let done = false;
          return {
            next: function () { if (done) return false; done = true; return true; },
            getString: function (col) {
              if (col === 'n') return String(state.newCount);
              if (col === 'maxts') return state.newMax;
              if (col === 'depts') return state.depts;
              return '';
            },
            close: function () {},
          };
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

function installPing(state) {
  h.state.props = { NOTIFY_PENDING_REVIEW: 'true', ADMIN_EMAILS: 'admin@x.com' };
  h.ctx.getAdminEmails_ = function () { return ['admin@x.com']; };
  h.ctx.getDashboardNeonConn_ = function () { return pingConn(state); };
  const mails = [];
  h.ctx.MailApp = { sendEmail: function (m) { mails.push(m); } };
  return mails;
}

test('Gap #3: flag off -> no query, no mail', function () {
  const state = { baselineMax: '2026-07-01 10:00:00', newCount: 3, newMax: '', depts: '' };
  const mails = installPing(state);
  h.state.props.NOTIFY_PENDING_REVIEW = 'false';
  h.ctx.getDashboardNeonConn_ = function () { throw new Error('must not connect'); };
  h.call('escPendingReviewPing_');
  assert.equal(mails.length, 0);
});

test('Gap #3: first run baselines silently; second run pings once and advances the watermark', function () {
  const state = { baselineMax: '2026-07-01 10:00:00', newCount: 2,
                  newMax: '2026-07-02 09:00:00', depts: 'CSR, Sales' };
  const mails = installPing(state);
  h.call('escPendingReviewPing_');   // baseline
  assert.equal(mails.length, 0, 'no backlog blast');
  assert.equal(h.state.props.ESC_REVIEW_PING_WATERMARK, '2026-07-01 10:00:00');
  h.call('escPendingReviewPing_');   // real run
  assert.equal(mails.length, 1, 'one count-only email');
  assert.equal(state.boundWatermark, '2026-07-01 10:00:00', 'queried since the baseline');
  assert.match(mails[0].subject, /2 escalation submissions awaiting review/);
  assert.match(mails[0].body, /CSR, Sales/);
  assert.ok(mails[0].body.indexOf('patient') === -1 || /no call\/patient detail/.test(mails[0].body),
    'PII-free: only the count-only disclaimer mentions patients');
  assert.equal(h.state.props.ESC_REVIEW_PING_WATERMARK, '2026-07-02 09:00:00', 'advanced after confirmed send');
});

test('Gap #3: a mail failure leaves the watermark un-advanced (OPS-1 retry)', function () {
  const state = { baselineMax: '2026-07-01 10:00:00', newCount: 1,
                  newMax: '2026-07-02 09:00:00', depts: 'CSR' };
  installPing(state);
  h.state.props.ESC_REVIEW_PING_WATERMARK = '2026-07-01 10:00:00';
  h.ctx.MailApp = { sendEmail: function () { throw new Error('quota'); } };
  h.call('escPendingReviewPing_');
  assert.equal(h.state.props.ESC_REVIEW_PING_WATERMARK, '2026-07-01 10:00:00',
    'same batch retries on the next hourly run');
});

// -- R20: per-dept badge counts ----------------------------------------------

// Fake conn for the grouped badge query: one rs row per department.
function badgeConn(rows) {
  return {
    prepareStatement: function () {
      let i = -1;
      return {
        setString: function () {},
        executeQuery: function () {
          return {
            next: function () { i++; return i < rows.length; },
            getString: function (col) {
              const r = rows[i];
              const map = { department: r.dept, n_open: String(r.open),
                n_review: String(r.review), n_overdue: String(r.overdue) };
              return map[col] == null ? null : map[col];
            },
            close: function () {},
          };
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

test('R20: getEscalationsBadge sums totals from per-dept groups; byDept lists open depts busiest-first, review-only depts excluded', function () {
  h.state.userEmail = 'a@x.com';
  h.ctx.resolveUser_ = function () { return { role: 'admin', email: 'a@x.com' }; };
  h.ctx.getDashboardNeonConn_ = function () {
    return badgeConn([
      { dept: 'CSR',     open: 1, review: 0, overdue: 0 },
      { dept: 'Sales',   open: 3, review: 1, overdue: 2 },
      { dept: 'Billing', open: 0, review: 2, overdue: 0 },   // review-only: totals yes, byDept no
    ]);
  };
  const b = h.call('getEscalationsBadge');
  assert.equal(b.available, true);
  assert.equal(b.open, 4);
  assert.equal(b.review, 3);
  assert.equal(b.overdue, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(b.byDept)), [
    { dept: 'Sales', open: 3, overdue: 2 },
    { dept: 'CSR',   open: 1, overdue: 0 },
  ]);
});

// -- Phase A (agent role): deny sweep -----------------------------------------
// The fail-closed agent user shape (departments []) plus the new allowlists
// must refuse an agent at EVERY escalation surface. If a future verb accepts
// one, this sweep is the tripwire.

const AGENT_FIXTURE_ = {
  email: 'agent1@x.com', role: 'agent', department: null, departments: [],
  assignedDepartments: [], allDepts: false, agentDept: 'CSR', agentName: 'Maria Lopez',
};

test('Phase A sweep: escalation entry points + row gate + verbs all refuse the agent role', function () {
  const log = { writes: [] };
  installReview(AGENT_FIXTURE_,
    { status: 'pending', department: 'CSR', caller: 'c', patientName: 'p',
      trx: 't', area: '', reason: 'r', source: 'manual' }, log);

  assert.throws(function () { h.call('getEscalationsInit'); }, /Not authorized/);
  assert.throws(function () { h.call('getEscalationsBadge'); }, /Not authorized/);
  assert.throws(function () { h.call('getEscalations', {}); }, /Not authorized/);
  assert.throws(function () { h.fn('escAssertRowAccess_')(AGENT_FIXTURE_, 'CSR'); }, /Not authorized/);
  // Worklist verbs ride escAssertRowAccess_ -- exercise two directly to pin
  // the wiring, not just the helper.
  assert.throws(function () { h.call('resolveEscalation', { id: 'e1', resolution: 'x' }); }, /Not authorized/);
  assert.throws(function () { h.call('approveEscalation', { id: 'e1' }); }, /Not authorized/);
  assert.throws(function () { h.call('deleteEscalation', { id: 'e1' }); }, /admin-only/);   // 2a
  assert.equal(log.writes.length, 0, 'nothing was written on any refused call');
});

// -- 2a: admin permanent delete ----------------------------------------------

test('2a: deleteEscalation is ADMIN-ONLY -- a manager on the row\'s own dept and the all-departments manager are both refused', function () {
  const log = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', departments: ['CSR'], email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('deleteEscalation', { id: 'e1' }); }, /admin-only/);
  installReview({ role: 'manager', allDepts: true, department: null, departments: ['CSR', 'Sales'], email: 'all@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('deleteEscalation', { id: 'e1' }); }, /admin-only/);
  assert.equal(log.writes.length, 0, 'no writes on a refusal');
});

test('2a: an admin delete removes the activity trail THEN the row in ONE transaction, refreshes the snapshot, and audits without PHI', function () {
  const log = { writes: [] };
  installReview({ role: 'admin', email: 'admin@x.com' },
    { status: 'resolved', department: 'Sales', caller: 'Jane Caller', patientName: 'Pat Patient', trx: 'TRX9', reason: 'r' }, log);
  const usage = [];
  h.ctx.logReportUsage_ = function (report, dept, user, cacheHit) { usage.push({ report: report, dept: dept, email: user && user.email, cacheHit: cacheHit }); };
  const snap = [];
  h.ctx.escSnapshotMaybeRefresh_ = function (conn, force) { snap.push({ force: !!force, afterCommit: log.commits === 1 }); };
  const res = h.call('deleteEscalation', { id: 'e1' });
  assert.equal(res.id, 'e1'); assert.equal(res.deleted, 1);   // property checks: vm-realm object
  const dels = log.writes.map(function (w) { return w.sql; });
  assert.deepEqual(dels, ['DELETE FROM escalation_activity WHERE escalation_id = ?', 'DELETE FROM escalations WHERE id = ?'],
    'trail first (no orphaned activity rows), then the row, nothing else');
  assert.equal(log.writes[0].params[0], 'e1');
  assert.equal(log.writes[1].params[0], 'e1');
  assert.equal(log.commits, 1, 'one commit');
  assert.equal(log.rollbacks || 0, 0);
  assert.deepEqual(snap, [{ force: true, afterCommit: true }], 'the outage snapshot is refreshed UNCONDITIONALLY, after the commit');
  assert.equal(usage.length, 1);
  assert.equal(usage[0].report, 'escalations:delete');
  assert.equal(usage[0].dept, 'Sales');
  assert.equal(usage[0].email, 'admin@x.com');
  const audit = JSON.stringify(usage);
  ['Jane Caller', 'Pat Patient', 'TRX9', 'e1'].forEach(function (pii) {
    assert.ok(audit.indexOf(pii) === -1, 'the usage row must not carry "' + pii + '" (no PHI, no id in the usage sheet)');
  });
});

test('SEC-3: the delete records the gone id BEFORE refreshing, and reports a refresh that did not land', function () {
  const log = { writes: [] };
  installReview({ role: 'admin', email: 'admin@x.com' }, { status: 'resolved', department: 'Sales', reason: 'r' }, log);
  h.ctx.logReportUsage_ = function () {};
  delete h.state.props.ESC_SNAPSHOT_DELETED;
  const seenAtRefresh = [];
  h.ctx.escSnapshotMaybeRefresh_ = function () { seenAtRefresh.push(h.state.props.ESC_SNAPSHOT_DELETED || null); return false; };
  const res = h.call('deleteEscalation', { id: 'e1' });
  assert.equal(res.deleted, 1);
  assert.equal(res.snapshotRefreshFailed, true, 'a refresh that did not land is reported, not swallowed');
  assert.deepEqual(seenAtRefresh, ['["e1"]'], 'the exclusion is written before the refresh runs');

  // A refresh that lands carries no flag.
  installReview({ role: 'admin', email: 'admin@x.com' }, { status: 'resolved', department: 'Sales', reason: 'r' }, { writes: [] });
  h.ctx.logReportUsage_ = function () {};
  h.ctx.escSnapshotMaybeRefresh_ = function () { return true; };
  const ok = h.call('deleteEscalation', { id: 'e1' });
  assert.equal(ok.snapshotRefreshFailed, undefined);
});

test('2a: an unknown id is a no-op -- { deleted: 0 }, no writes, no throw (double click / stale card)', function () {
  const log = { writes: [] };
  installReview({ role: 'admin', email: 'admin@x.com' }, null, log);
  h.ctx.logReportUsage_ = function () { throw new Error('must not be called'); };
  const res = h.call('deleteEscalation', { id: 'nope' });
  assert.equal(res.id, 'nope'); assert.equal(res.deleted, 0);   // property checks: vm-realm object
  assert.equal(log.writes.length, 0);
  assert.equal(log.commits || 0, 0);
  assert.throws(function () { h.call('deleteEscalation', {}); }, /Missing escalation id/);
});

test('2a: a failed DELETE rolls back and surfaces the error -- never a half-deleted escalation', function () {
  const log = { writes: [] };
  installReview({ role: 'admin', email: 'admin@x.com' }, { status: 'pending', department: 'CSR', reason: 'r' }, log);
  const conn = h.ctx.getDashboardNeonConn_();
  const orig = conn.prepareStatement;
  conn.prepareStatement = function (sql) {
    const st = orig(sql);
    if (sql.indexOf('DELETE FROM escalations WHERE') === 0) st.execute = function () { throw new Error('boom'); };
    return st;
  };
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  assert.throws(function () { h.call('deleteEscalation', { id: 'e1' }); }, /boom/);
  assert.equal(log.rollbacks, 1, 'rolled back');
  assert.equal(log.commits || 0, 0, 'never committed');
});

// ESC-R1 (owner ruling 2026-09-30): an ADMIN moves an escalation to another
// department. Pending and in-progress only; the status is kept; the move is
// its own `reassigned` activity row; the new dept's managers are notified
// under NOTIFY_ON_NEW_ESCALATION; updateEscalation can no longer change the
// department.
function installMove(user, row, log, extraProps) {
  installReview(user, row, log);
  h.ctx.getAllDepartments_ = function () { return ['CSR', 'Sales', 'Power']; };
  h.ctx.escSnapshotAfterWrite_ = function () {};
  h.ctx.lookupDeptManagers_ = function (d) { return d === 'Sales' ? ['sales.mgr@x.com'] : []; };
  h.state.props = Object.assign({ ADMIN_EMAILS: 'admin@x.com' }, extraProps || {});
  h.state.sentEmails.length = 0;
  // Gap #3's tests above leave a throwing MailApp behind -- install a fresh capture.
  h.ctx.MailApp = { sendEmail: function (m) { h.state.sentEmails.push(m); } };
}

test('ESC-R1: moveEscalation is ADMIN-ONLY -- a dept manager and the all-departments manager are refused', function () {
  const log = { writes: [] };
  installMove({ role: 'manager', department: 'CSR', departments: ['CSR'], email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('moveEscalation', { id: 'e1', department: 'Sales' }); }, /admin-only/);
  installMove({ role: 'manager', allDepts: true, department: null, departments: ['CSR', 'Sales'], email: 'all@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('moveEscalation', { id: 'e1', department: 'Sales' }); }, /admin-only/);
  assert.equal(log.writes.length, 0, 'no writes on a refusal');
});

test('ESC-R1: an admin moves a PENDING escalation -- dept updated, status untouched, "reassigned" trail row, new dept notified', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' },
    { status: 'pending', department: 'CSR', patientName: 'Pat', trx: 'T1', reason: 'r' }, log,
    { NOTIFY_ON_NEW_ESCALATION: 'true' });
  h.state.userEmail = 'admin@x.com';
  const res = JSON.parse(JSON.stringify(h.call('moveEscalation', { id: 'e1', department: 'Sales', note: 'Sales owns this account' })));
  assert.deepEqual(res, { id: 'e1', from: 'CSR', to: 'Sales' });
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; });
  assert.equal(upd.length, 1);
  assert.equal(upd[0].sql, 'UPDATE escalations SET department = ?, updated_at = now() WHERE id = ?', 'the department only -- never the status');
  assert.deepEqual(upd[0].params, ['Sales', 'e1']);
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(act.params[2], 'reassigned');
  assert.equal(act.params[3], 'admin@x.com');
  assert.equal(act.params[4], 'CSR → Sales: Sales owns this account');
  assert.equal(log.commits, 1);
  const real = h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject); });
  assert.equal(real.length, 1, 'the NEW dept\'s managers are told');
  assert.equal(real[0].to, 'sales.mgr@x.com');
  assert.equal(real[0].subject, 'Escalation moved to Sales');
  assert.match(real[0].htmlBody, /moved to your department from CSR/);
});

test('ESC-R1: an IN-PROGRESS escalation moves too and stays in progress; no email with the flag off', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' },
    { status: 'in_progress', department: 'CSR', reason: 'r' }, log);
  h.call('moveEscalation', { id: 'e1', department: 'Power' });
  const sqls = log.writes.map(function (w) { return w.sql; });
  assert.ok(sqls.every(function (q) { return q.indexOf('SET status') === -1; }), 'status is not touched');
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(act.params[4], 'CSR → Power', 'no note -> just the move');
  assert.equal(h.state.sentEmails.length, 0, 'NOTIFY_ON_NEW_ESCALATION unset -> no email');
});

test('ESC-R1: resolved / rejected / awaiting-review / same-dept / unknown-dept moves are refused with no writes', function () {
  [['resolved', /reopen it first/], ['rejected', /reopen it first/], ['pending_review', /approve or reject it first/]]
    .forEach(function (c) {
      const log = { writes: [] };
      installMove({ role: 'admin', email: 'admin@x.com' }, { status: c[0], department: 'CSR', reason: 'r' }, log);
      assert.throws(function () { h.call('moveEscalation', { id: 'e1', department: 'Sales' }); }, c[1], c[0]);
      assert.equal(log.writes.length, 0, c[0] + ': no writes');
    });
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, { status: 'pending', department: 'CSR', reason: 'r' }, log);
  assert.throws(function () { h.call('moveEscalation', { id: 'e1', department: 'CSR' }); }, /already assigned to CSR/);
  assert.throws(function () { h.call('moveEscalation', { id: 'e1', department: 'Nope' }); }, /Unknown department: Nope/);
  assert.equal(log.writes.length, 0);
});

test('ESC-R1: updateEscalation no longer changes the department (a move is its own recorded action)', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, { status: 'pending', department: 'CSR', reason: 'r' }, log);
  h.call('updateEscalation', { id: 'e1', department: 'Sales', reason: 'new reason' });
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.ok(upd.sql.indexOf('department') === -1, 'the edit UPDATE never names the department column');
  assert.ok(upd.params.indexOf('Sales') === -1);
});

// ESC-L1 (Step 2a, owner ruling 2026-09-30): one escalation assigned to
// several departments = one LINKED COPY per department sharing a group_id.
// Each dept works its own copy; the card names the others; counting stays
// per copy with a "(N linked)" label; one email per manager across the group.
test('ESC-L1: escRequestedDepts_ takes `departments` or the legacy single `department`, trimmed + de-duplicated', function () {
  const f = h.fn('escRequestedDepts_');
  assert.deepEqual(JSON.parse(JSON.stringify(f({ departments: [' CSR', 'Sales', 'CSR', ''] }))), ['CSR', 'Sales']);
  assert.deepEqual(JSON.parse(JSON.stringify(f({ department: 'Power' }))), ['Power']);
  assert.throws(function () { f({ departments: [] }); }, /Pick at least one department/);
  assert.throws(function () { f({}); }, /Pick at least one department/);
});

test('ESC-L1: a two-department create writes two copies sharing ONE group_id, each with its own trail row, in ONE commit', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, null, log);
  const res = JSON.parse(JSON.stringify(h.call('createEscalation',
    { departments: ['CSR', 'Sales'], reason: 'Caller disputes both teams', patientName: 'Pat' })));
  const ins = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalations ') === 0; });
  assert.equal(ins.length, 2, 'one row per department');
  assert.deepEqual(ins.map(function (w) { return w.params[1]; }), ['CSR', 'Sales']);
  assert.ok(ins[0].params[11], 'a group id is bound');
  assert.equal(ins[0].params[11], ins[1].params[11], 'both copies share the group id');
  assert.notEqual(ins[0].params[0], ins[1].params[0], 'each copy has its own id');
  assert.equal(ins[0].params[4], 'Pat'); assert.equal(ins[1].params[4], 'Pat');
  const acts = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; });
  assert.deepEqual(acts.map(function (w) { return w.params[1]; }), ins.map(function (w) { return w.params[0]; }),
    'a created trail row per copy');
  assert.equal(log.commits, 1, 'all copies atomically');
  assert.equal(res.groupId, ins[0].params[11]);
  assert.equal(res.ids.length, 2);
  assert.equal(res.id, res.ids[0], 'legacy `id` is the first copy');
});

test('ESC-L1: a single-department create stays standalone (group_id NULL) -- byte-compatible with the legacy payload', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, null, log);
  const res = JSON.parse(JSON.stringify(h.call('createEscalation', { department: 'CSR', reason: 'r' })));
  const ins = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalations ') === 0; });
  assert.equal(ins.length, 1);
  assert.equal(ins[0].params[11], '', "'' binds through NULLIF -> NULL");
  assert.equal(res.groupId, null);
  // An unknown dept anywhere in the list refuses the whole create.
  const log2 = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, null, log2);
  assert.throws(function () { h.call('createEscalation', { departments: ['CSR', 'Nope'], reason: 'r' }); }, /Unknown department: Nope/);
  assert.equal(log2.writes.length, 0);
});

test('ESC-L1: escLinkedRecipientGroups_ sends one email per manager -- a manager of two linked depts gets ONE naming both', function () {
  const f = h.fn('escLinkedRecipientGroups_');
  // csr2 shares csr's department set -> one message To both; CSR@X.com is a
  // case-variant repeat of csr@x.com -> not a second recipient.
  const mgrs = { CSR: ['csr@x.com', 'Both@x.com', 'csr2@x.com', 'CSR@X.com'], Sales: ['both@x.com', 'sales@x.com'], Power: [] };
  const g = JSON.parse(JSON.stringify(f(['CSR', 'Sales', 'Power'], function (d) { return mgrs[d]; })));
  assert.deepEqual(g, [
    { depts: ['CSR'], emails: ['csr@x.com', 'csr2@x.com'] },
    { depts: ['CSR', 'Sales'], emails: ['Both@x.com'] },
    { depts: ['Sales'], emails: ['sales@x.com'] },
  ]);
});

test('ESC-L1: a linked create emails each manager set once, naming the other linked departments (flag-gated)', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, null, log, { NOTIFY_ON_NEW_ESCALATION: 'true' });
  h.ctx.lookupDeptManagers_ = function (d) { return d === 'CSR' ? ['csr@x.com'] : d === 'Sales' ? ['sales@x.com'] : []; };
  h.call('createEscalation', { departments: ['CSR', 'Sales'], reason: 'r' });
  const real = h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject); });
  assert.equal(real.length, 2);
  const csr = real.filter(function (m) { return m.to === 'csr@x.com'; })[0];
  assert.equal(csr.subject, 'New escalation logged — CSR');
  assert.match(csr.htmlBody, /also assigned to Sales/);
  const sales = real.filter(function (m) { return m.to === 'sales@x.com'; })[0];
  assert.match(sales.htmlBody, /also assigned to CSR/);
  // Flag off -> nothing.
  installMove({ role: 'admin', email: 'admin@x.com' }, null, { writes: [] });
  h.call('createEscalation', { departments: ['CSR', 'Sales'], reason: 'r' });
  assert.equal(h.state.sentEmails.length, 0);
});

test('ESC-L1: moving a linked copy into a dept that already holds one is refused with no writes', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupHit: true }, log);
  assert.throws(function () { h.call('moveEscalation', { id: 'e1', department: 'Sales' }); },
    /Sales already has a linked copy of this escalation/);
  assert.equal(log.writes.length, 0);
  assert.deepEqual(log.groupProbes[0], ['g1', 'Sales', 'e1'], 'probe excludes the moving copy itself');
  // No sibling there -> the move goes through; a standalone row never probes.
  const log2 = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupHit: false }, log2);
  h.call('moveEscalation', { id: 'e1', department: 'Power' });
  assert.equal(log2.commits, 1);
  const log3 = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, { status: 'pending', department: 'CSR', reason: 'r' }, log3);
  h.call('moveEscalation', { id: 'e1', department: 'Sales' });
  assert.equal((log3.groupProbes || []).length, 0);
});

test('ESC-L1: the list + snapshot SELECTs carry group_id and the per-row linked summary', function () {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../apps-script/department-dashboard/Escalations.gs'), 'utf8');
  const linkedUses = src.split('ESC_LINKED_SQL_ + ').length - 1;
  assert.equal(linkedUses, 2, 'getEscalations AND the snapshot query select the linked summary');
  assert.match(h.ctx.ESC_LINKED_SQL_, /s\.group_id = e\.group_id AND s\.id <> e\.id/, 'siblings only, never the row itself');
});

function linkedBadgeConn(failLinked, rows) {
  const seen = [];
  return { seen: seen, conn: {
    prepareStatement: function (sql) {
      seen.push(sql);
      return {
        setString: function () {},
        executeQuery: function () {
          if (failLinked && sql.indexOf('n_linked') !== -1) throw new Error('column "group_id" does not exist');
          let i = -1;
          return { next: function () { return ++i < rows.length; },
            getString: function (c) { return rows[i][c] == null ? null : String(rows[i][c]); }, close: function () {} };
        },
        close: function () {},
      };
    },
    close: function () {},
  } };
}

test('ESC-L1: the badge reports the open linked copies, and FALLS BACK to the pre-2a query when group_id is missing', function () {
  h.ctx.resolveUser_ = function () { return { role: 'admin', email: 'admin@x.com' }; };
  const rows = [{ department: 'CSR', n_open: 3, n_review: 1, n_linked: 2, n_overdue: 1 },
                { department: 'Sales', n_open: 1, n_review: 0, n_linked: 1, n_overdue: 0 }];
  let b = linkedBadgeConn(false, rows);
  h.ctx.getDashboardNeonConn_ = function () { return b.conn; };
  let out = JSON.parse(JSON.stringify(h.call('getEscalationsBadge')));
  assert.equal(out.available, true);
  assert.equal(out.open, 4);
  assert.equal(out.linked, 3);
  b = linkedBadgeConn(true, rows);
  h.ctx.getDashboardNeonConn_ = function () { return b.conn; };
  out = JSON.parse(JSON.stringify(h.call('getEscalationsBadge')));
  assert.equal(out.available, true, 'a missing column costs the label, never the badge');
  assert.equal(out.open, 4);
  assert.equal(out.linked, 0);
  assert.equal(b.seen.length, 2);
  assert.equal(b.seen[1].indexOf('n_linked'), -1);
});

// ESC-L2 (Step 2b, owner decisions 2026-09-30): the SHARED THREAD across
// linked copies, admin edit sync, "Link another department", the soft
// REMOVE (kept in the thread, read-only for the removed dept) and
// delete-all-linked.
const ADMIN = { role: 'admin', email: 'admin@x.com' };
const CSR_MGR = { role: 'manager', department: 'CSR', departments: ['CSR'], email: 'mgr@x.com' };

test('ESC-L2: every write verb refuses a REMOVED copy with no writes (read-only once removed)', function () {
  const removed = { status: 'removed', department: 'CSR', reason: 'r', groupId: 'g1' };
  [
    [CSR_MGR, 'resolveEscalation', { id: 'e1', resolution: 'done' }],
    [CSR_MGR, 'reopenEscalation', { id: 'e1', reason: 'why' }],
    [CSR_MGR, 'startEscalation', { id: 'e1' }],
    [CSR_MGR, 'updateEscalationComment', { id: 'e1', comments: 'note' }],
    [ADMIN, 'updateEscalation', { id: 'e1', reason: 'x' }],
    [ADMIN, 'moveEscalation', { id: 'e1', department: 'Sales' }],
    [ADMIN, 'linkEscalationDepartment', { id: 'e1', department: 'Sales' }],
  ].forEach(function (c) {
    const log = { writes: [] };
    installMove(c[0], removed, log);
    assert.throws(function () { h.call(c[1], c[2]); }, /CSR was removed from this escalation/, c[1]);
    assert.equal(log.writes.length, 0, c[1] + ': no writes');
  });
});

test('ESC-L2: a linked copy\'s Activity is the WHOLE group thread, tagged by department; the gate stays on the requested copy', function () {
  const log = { writes: [] };
  installMove(CSR_MGR, { status: 'removed', department: 'CSR', reason: 'r', groupId: 'g1',
    j: JSON.stringify([{ action: 'comment', department: 'Sales', removed: false }]) }, log);
  const res = JSON.parse(JSON.stringify(h.call('getEscalationActivity', { id: 'e1' })));
  assert.equal(res.linked, true);
  assert.equal(res.rows[0].department, 'Sales');
  const q = log.reads.filter(function (r) { return r.sql.indexOf('escalation_activity') !== -1; })[0];
  assert.match(q.sql, /JOIN escalations e ON e\.id = a\.escalation_id WHERE e\.group_id = \?/);
  assert.deepEqual(q.params, ['e1', 'g1'], 'own-flag id, then the group');
  // A manager of ANOTHER dept gets the not-found shape and no thread query.
  const log2 = { writes: [] };
  installMove({ role: 'manager', department: 'Sales', departments: ['Sales'], email: 's@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', j: '[{"action":"x"}]' }, log2);
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('getEscalationActivity', { id: 'e1' }))), { available: true, rows: [] });
  assert.equal(log2.reads.filter(function (r) { return r.sql.indexOf('escalation_activity') !== -1; }).length, 0);
  // A standalone row keeps the single-row query.
  const log3 = { writes: [] };
  installMove(CSR_MGR, { status: 'pending', department: 'CSR', reason: 'r', j: '[]' }, log3);
  const r3 = h.call('getEscalationActivity', { id: 'e1' });
  assert.equal(r3.linked, false);
  const q3 = log3.reads.filter(function (r) { return r.sql.indexOf('escalation_activity') !== -1; })[0];
  assert.match(q3.sql, /WHERE escalation_id = \?\) t$/);
});

test('ESC-L2: an admin edit of a linked copy writes the shared fields to EVERY copy (one statement), one trail entry', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 3 }, log);
  h.call('updateEscalation', { id: 'e1', reason: 'corrected reason', patientName: 'Pat' });
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; });
  assert.equal(upd.length, 1);
  assert.match(upd[0].sql, /WHERE group_id = \?$/);
  assert.equal(upd[0].params[6], 'g1');
  assert.ok(upd[0].sql.indexOf('status') === -1, 'never the per-copy status');
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; });
  assert.equal(act.length, 1);
  assert.equal(act[0].params[1], 'e1');
  assert.match(act[0].params[4], /applied to all 3 linked copies/);
  // Standalone: the old WHERE id = ?.
  const log2 = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r' }, log2);
  h.call('updateEscalation', { id: 'e1', reason: 'x' });
  const u2 = log2.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.match(u2.sql, /WHERE id = \?$/);
  assert.equal(u2.params[6], 'e1');
});

test('ESC-L2: linking a department to a STANDALONE escalation stamps a new group on it and copies the fields in SQL', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'resolved', department: 'CSR', reason: 'r', patientName: 'Pat' }, log,
    { NOTIFY_ON_NEW_ESCALATION: 'true' });
  const res = JSON.parse(JSON.stringify(h.call('linkEscalationDepartment', { id: 'e1', department: 'Sales', note: 'billing side' })));
  const grp = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations SET group_id') === 0; });
  assert.equal(grp.length, 1, 'the source joins the new group');
  assert.deepEqual(grp[0].params, [res.groupId, 'e1']);
  const ins = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalations') === 0; })[0];
  assert.match(ins.sql, /SELECT \?, \?, occurred_at, caller, patient_name, trx, area, reason, \?, \?, \?, \? FROM escalations WHERE id = \?/);
  assert.deepEqual(ins.params, [res.newId, 'Sales', 'pending', 'admin@x.com', 'manual', res.groupId, 'e1']);
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(act.params[1], res.newId);
  assert.equal(act.params[2], 'linked');
  assert.equal(act.params[4], 'Sales added to this escalation (linked from CSR): billing side');
  assert.equal(log.commits, 1);
  const real = h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject); });
  assert.equal(real.length, 1);
  assert.equal(real[0].to, 'sales.mgr@x.com');
  assert.match(real[0].htmlBody, /also assigned to CSR/);
});

test('ESC-L2: linking into an existing group reuses its id; refusals write nothing', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'in_progress', department: 'CSR', reason: 'r', groupId: 'g1', groupDepts: ['CSR', 'Power'] }, log);
  const res = h.call('linkEscalationDepartment', { id: 'e1', department: 'Sales' });
  assert.equal(res.groupId, 'g1');
  assert.equal(log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations SET group_id') === 0; }).length, 0);
  [
    [{ status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupHit: true }, 'Sales', /Sales already has a linked copy/],
    [{ status: 'pending', department: 'CSR', reason: 'r' }, 'CSR', /already assigned to CSR/],
    [{ status: 'pending_review', department: 'CSR', reason: 'r' }, 'Sales', /awaiting review/],
    [{ status: 'rejected', department: 'CSR', reason: 'r' }, 'Sales', /pending, in-progress or resolved/],
    [{ status: 'pending', department: 'CSR', reason: 'r' }, 'Nope', /Unknown department: Nope/],
  ].forEach(function (c) {
    const l = { writes: [] };
    installMove(ADMIN, c[0], l);
    assert.throws(function () { h.call('linkEscalationDepartment', { id: 'e1', department: c[1] }); }, c[2]);
    assert.equal(l.writes.length, 0);
  });
  installMove(CSR_MGR, { status: 'pending', department: 'CSR', reason: 'r' }, { writes: [] });
  assert.throws(function () { h.call('linkEscalationDepartment', { id: 'e1', department: 'Sales' }); }, /admin-only/);
});

test('ESC-L2: REMOVE is a soft status with who / when / why, a "removed" thread entry, and one commit', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'in_progress', department: 'CSR', reason: 'r', groupId: 'g1', activeOthers: 1 }, log);
  const res = JSON.parse(JSON.stringify(h.call('removeEscalationDepartment', { id: 'e1', reason: 'Dispute upheld: billing matter' })));
  assert.deepEqual(res, { id: 'e1', department: 'CSR' });
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.match(upd.sql, /removed_by = \?, removed_at = now\(\), removed_reason = \?, status_before_removal = \?/);
  assert.deepEqual(upd.params, ['removed', 'admin@x.com', 'Dispute upheld: billing matter', 'in_progress', 'e1'],
    'ESC-L3: the prior status is kept for a restore');
  assert.equal(log.writes.filter(function (w) { return w.sql.indexOf('DELETE') === 0; }).length, 0, 'never a delete');
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(act.params[2], 'removed');
  assert.equal(act.params[4], 'CSR removed from this escalation (was in_progress): Dispute upheld: billing matter');
  assert.equal(log.commits, 1);
});

test('ESC-L2: REMOVE refuses a missing reason, a standalone escalation, the LAST active copy, an already-removed copy, and managers', function () {
  [
    [ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', activeOthers: 1 }, '', /reason for removing/],
    [ADMIN, { status: 'pending', department: 'CSR', reason: 'r' }, 'why', /one department only/],
    [ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', activeOthers: 0 }, 'why', /last department still on this escalation/],
    [ADMIN, { status: 'removed', department: 'CSR', reason: 'r', groupId: 'g1', activeOthers: 1 }, 'why', /already removed/],
    [CSR_MGR, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', activeOthers: 1 }, 'why', /admin-only/],
  ].forEach(function (c) {
    const log = { writes: [] };
    installMove(c[0], c[1], log);
    assert.throws(function () { h.call('removeEscalationDepartment', { id: 'e1', reason: c[2] }); }, c[3]);
    assert.equal(log.writes.length, 0);
  });
});

test('ESC-L2: delete defaults to ONE copy; allLinked deletes every copy + the whole thread in one transaction', function () {
  const usage = [];
  const log = { writes: [] };
  // activeOthers: 2 -- the two siblings are still active (ESC-D4's guard
  // refuses deleting the LAST active copy alone).
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 3, activeOthers: 2, groupDepts: ['CSR', 'Sales'] }, log);
  h.ctx.logReportUsage_ = function (report, dept) { usage.push(dept); };
  const one = JSON.parse(JSON.stringify(h.call('deleteEscalation', { id: 'e1' })));
  assert.equal(one.deleted, 1);
  assert.deepEqual(log.writes.map(function (w) { return w.params; }), [['e1'], ['e1']], 'by id only');
  const log2 = { writes: [] };
  installMove(ADMIN, { status: 'removed', department: 'Power', reason: 'r', groupId: 'g1', groupSize: 3, groupDepts: ['CSR', 'Sales'] }, log2);
  h.ctx.logReportUsage_ = function (report, dept) { usage.push(dept); };
  const all = JSON.parse(JSON.stringify(h.call('deleteEscalation', { id: 'e1', allLinked: true })));
  assert.deepEqual(all, { id: 'e1', deleted: 3, allLinked: true });
  assert.equal(log2.writes.length, 2);
  assert.match(log2.writes[0].sql, /DELETE FROM escalation_activity WHERE escalation_id IN \(SELECT id FROM escalations WHERE group_id = \?\)/);
  assert.equal(log2.writes[1].sql, 'DELETE FROM escalations WHERE group_id = ?');
  assert.deepEqual(log2.writes[1].params, ['g1']);
  assert.equal(log2.commits, 1);
  assert.equal(usage[1], 'CSR + Sales + Power', 'the audit names every department, never an id or PHI');
});

test('ESC-D8: a delete hands the deleted ids to the backup scrub AFTER the commit, with the lock released; delete-all passes every copy', function () {
  const calls = [];
  const scrubStub = function (ids) {
    calls.push({ ids: Array.from(ids), lockHeld: h.state.lockHeld, commits: log.commits || 0 });
    return { status: 'pending' };
  };
  let log = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r' }, log);
  h.ctx.logReportUsage_ = function () {};
  h.ctx.nbScrubAfterDelete_ = scrubStub;
  try {
    const one = JSON.parse(JSON.stringify(h.call('deleteEscalation', { id: 'e1' })));
    assert.equal(one.backupScrub, 'pending', 'the client learns the scrub is still queued');
    assert.deepEqual(calls[0], { ids: ['e1'], lockHeld: false, commits: 1 });

    log = { writes: [] };
    installMove(ADMIN, { status: 'removed', department: 'Power', reason: 'r', groupId: 'g1', groupSize: 3,
      groupDepts: ['CSR', 'Sales'], groupIds: ['e1', 'e2', 'e3'] }, log);
    h.ctx.logReportUsage_ = function () {};
    h.ctx.nbScrubAfterDelete_ = scrubStub;
    h.call('deleteEscalation', { id: 'e1', allLinked: true });
    assert.deepEqual(calls[1].ids, ['e1', 'e2', 'e3']);

    // A failed delete never scrubs.
    log = { writes: [] };
    installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r' }, log);
    const conn = h.ctx.getDashboardNeonConn_();
    const orig = conn.prepareStatement;
    conn.prepareStatement = function (sql) {
      const st = orig(sql);
      if (sql.indexOf('DELETE FROM escalations WHERE') === 0) st.execute = function () { throw new Error('boom'); };
      return st;
    };
    h.ctx.getDashboardNeonConn_ = function () { return conn; };
    h.ctx.nbScrubAfterDelete_ = scrubStub;
    assert.throws(function () { h.call('deleteEscalation', { id: 'e1' }); }, /boom/);
    assert.equal(calls.length, 2);
  } finally {
    delete h.ctx.nbScrubAfterDelete_;
  }
});

test('ESC-L2: "removed" is a list filter + count, and the list carries who/when/why for the card', function () {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../apps-script/department-dashboard/Escalations.gs'), 'utf8');
  assert.match(src, /'rejected', 'removed', 'all'\]\.indexOf\(status\)/);
  assert.match(src, /count\(\*\) FILTER \(WHERE status = 'removed'\) AS n_removed/);
  assert.match(src, /removed_by, " \+ escLocalTsSql_\('removed_at'\) \+ " AS removed_at, removed_reason, /);
  // The open-status lists (badge / snapshot / overdue) never include it.
  assert.ok(!/IN \('pending','in_progress'[^)]*'removed'/.test(src));
});

// ESC-L3 (2026-09-30): RESTORE a removed department -- the undo of a
// removal. Admin-only; back to the status it had; the thread keeps both.
test('ESC-L3: restore returns a removed copy to its PRIOR status, clears the removal record, and adds a "restored" entry', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'removed', department: 'CSR', reason: 'r', groupId: 'g1', statusBeforeRemoval: 'in_progress',
    groupDepts: ['Sales'] }, log, { NOTIFY_ON_NEW_ESCALATION: 'true' });
  h.ctx.lookupDeptManagers_ = function (d) { return d === 'CSR' ? ['csr@x.com'] : []; };
  const res = JSON.parse(JSON.stringify(h.call('restoreEscalationDepartment', { id: 'e1', note: 'dispute reopened' })));
  assert.deepEqual(res, { id: 'e1', department: 'CSR', status: 'in_progress' });
  const upd = log.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; })[0];
  assert.match(upd.sql, /removed_by = NULL, removed_at = NULL, removed_reason = NULL, status_before_removal = NULL/);
  assert.deepEqual(upd.params, ['in_progress', 'e1']);
  const a = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })[0];
  assert.equal(a.params[2], 'restored');
  assert.equal(a.params[4], 'CSR restored to this escalation (back to in progress): dispute reopened');
  assert.equal(log.commits, 1);
  const real = h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject); });
  assert.equal(real.length, 1);
  assert.equal(real[0].subject, 'Escalation returned to CSR');
  assert.match(real[0].htmlBody, /also assigned to Sales/);
});

test('ESC-L3: a copy removed while RESOLVED comes back resolved (no email); an unknown prior status comes back pending', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'removed', department: 'CSR', reason: 'r', groupId: 'g1', statusBeforeRemoval: 'resolved' }, log,
    { NOTIFY_ON_NEW_ESCALATION: 'true' });
  h.ctx.lookupDeptManagers_ = function () { return ['csr@x.com']; };
  assert.equal(h.call('restoreEscalationDepartment', { id: 'e1' }).status, 'resolved');
  assert.equal(h.state.sentEmails.length, 0, 'nothing re-enters a worklist -> no email');
  const f = h.fn('escRestoreStatus_');
  assert.equal(f(null), 'pending');
  assert.equal(f('removed'), 'pending');
  assert.equal(f('pending_review'), 'pending');
  assert.equal(f('in_progress'), 'in_progress');
});

test('ESC-L3: only a REMOVED copy restores, only for an admin; linking or moving onto a removed dept points at Restore', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1' }, log);
  assert.throws(function () { h.call('restoreEscalationDepartment', { id: 'e1' }); }, /not removed from this escalation/);
  assert.equal(log.writes.length, 0);
  installMove(CSR_MGR, { status: 'removed', department: 'CSR', reason: 'r', groupId: 'g1' }, { writes: [] });
  assert.throws(function () { h.call('restoreEscalationDepartment', { id: 'e1' }); }, /admin-only/);
  ['linkEscalationDepartment', 'moveEscalation'].forEach(function (fn) {
    const l = { writes: [] };
    installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupHit: true, groupHitStatus: 'removed' }, l);
    assert.throws(function () { h.call(fn, { id: 'e1', department: 'Sales' }); }, /Sales was removed from this escalation — use Restore/, fn);
    assert.equal(l.writes.length, 0, fn);
  });
});

// ESC-G1 (reflect 207-211): a REMOVED copy is read-only, but only the verbs
// written in 2b were taught that. This sweep makes it structural: every
// PUBLIC Escalations.gs function that commits a write must call
// escAssertNotRemoved_ -- or be listed here with the reason it may not.
const ESC_REMOVED_GUARD_EXEMPT = {
  createEscalation: 'writes NEW copies -- there is no existing copy to be removed',
  removeEscalationDepartment: 'refuses a removed copy itself ("already removed")',
  restoreEscalationDepartment: 'REQUIRES a removed copy -- it is the undo',
  deleteEscalation: 'admin cleanup may delete a removed copy (and delete-all reaches them)',
  approveEscalation: 'pending_review-only allowlist; a removed copy can never be pending_review',
  rejectEscalation: 'pending_review-only allowlist; a removed copy can never be pending_review',
  backfillEscalationActivity: 'editor-run migration; inserts seed trail rows only, never a status change',
  backfillEscalationCommentGaps: 'ESC-C2 editor-run repair; adds missing thread comments only (a removed copy keeps its comments too)',
};

function escPublicWriters() {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../apps-script/department-dashboard/Escalations.gs'), 'utf8');
  const out = {};
  const re = /^function ([A-Za-z0-9]+)\s*\(/gm;
  let m;
  const starts = [];
  while ((m = re.exec(src))) starts.push({ name: m[1], at: m.index });
  starts.forEach(function (s, i) {
    const body = src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length);
    if (/conn\.commit\(\)/.test(body)) out[s.name] = body;   // public (no trailing _) + commits = a write verb
  });
  return out;
}

test('ESC-G1: every public escalation write verb refuses a removed copy, or is an exemption with a reason', function () {
  const writers = escPublicWriters();
  assert.ok(Object.keys(writers).length >= 10, 'the sweep found the write verbs');
  const missing = Object.keys(writers).filter(function (n) {
    return !ESC_REMOVED_GUARD_EXEMPT[n] && writers[n].indexOf('escAssertNotRemoved_(') === -1;
  });
  assert.deepEqual(missing, [], 'add escAssertNotRemoved_(meta) after the row gate, or exempt it here with a reason');
  // No stale exemptions: each one must still be a public writer.
  Object.keys(ESC_REMOVED_GUARD_EXEMPT).forEach(function (n) {
    assert.ok(writers[n], n + ' is exempt but is no longer a public write verb -- drop the exemption');
  });
});

// ESC-DDL / ESC-U1 (reflect 207-211): the linked-copy schema migration is
// best-effort but no longer SILENT, and the database enforces one copy per
// department per group.
function ddlConn(failOn) {
  const ran = [];
  return { ran: ran, conn: { createStatement: function () {
    return { execute: function (sql) {
      ran.push(sql);
      if (failOn && failOn.test(sql)) throw new Error('boom: ' + sql.slice(0, 30));
    }, close: function () {} };
  } } };
}

test('ESC-U1: escEnsureTable_ builds the PARTIAL unique (group_id, department) index, non-concurrently', function () {
  const d = ddlConn(null);
  h.call('escEnsureTable_', d.conn);
  const uq = d.ran.filter(function (q) { return /CREATE UNIQUE INDEX/.test(q); });
  assert.equal(uq.length, 1);
  assert.equal(uq[0], 'CREATE UNIQUE INDEX IF NOT EXISTS idx_escalations_group_dept ON escalations (group_id, department) WHERE group_id IS NOT NULL');
  assert.ok(!/CONCURRENTLY/.test(uq[0]), 'a failed concurrent build would leave an INVALID index behind');
});

test('ESC-DDL: a failing column DDL is LOGGED (not silent) and never blocks the index; a failing index build is logged, never thrown', function () {
  const logs = [];
  const prevLogger = h.ctx.Logger;
  h.ctx.Logger = { log: function () { logs.push(Array.prototype.join.call(arguments, ' ')); } };
  try {
    const d = ddlConn(/ADD COLUMN IF NOT EXISTS group_id/);
    assert.doesNotThrow(function () { h.call('escEnsureTable_', d.conn); });
    assert.ok(logs.some(function (l) { return /escEnsureTable_: linked-copy column DDL failed: boom/.test(l); }), logs.join('|'));
    assert.ok(d.ran.some(function (q) { return /CREATE UNIQUE INDEX/.test(q); }), 'the index still attempted');
    logs.length = 0;
    const d2 = ddlConn(/CREATE UNIQUE INDEX/);
    assert.doesNotThrow(function () { h.call('escEnsureTable_', d2.conn); });
    assert.ok(logs.some(function (l) { return /unique \(group_id, department\) index not built/.test(l); }));
    assert.ok(d2.ran.some(function (q) { return /CREATE TABLE IF NOT EXISTS escalation_activity/.test(q); }), 'later DDL still runs');
  } finally { h.ctx.Logger = prevLogger; }
});

test('ESC-DDL: escSchemaVerdict_ -- no table muted, missing columns warn (the outage case), missing index warn, else ok', function () {
  const f = h.fn('escSchemaVerdict_');
  const all = ['id', 'department', 'status', 'group_id', 'removed_by', 'removed_at', 'removed_reason', 'status_before_removal'];
  assert.equal(f({ columns: [], indexes: [] }).status, 'muted');
  const m = f({ columns: all.filter(function (c) { return c !== 'removed_at' && c !== 'group_id'; }), indexes: ['idx_escalations_group_dept'] });
  assert.equal(m.status, 'warn');
  assert.equal(m.value, 'missing column(s): group_id, removed_at');
  assert.match(m.hint, /EVERY escalation save and live Activity fail/);
  const i = f({ columns: all, indexes: ['escalations_pkey'] });
  assert.equal(i.status, 'warn');
  assert.match(i.value, /one-copy-per-department index missing/);
  assert.match(i.hint, /HAVING count\(\*\) > 1/);
  assert.equal(f({ columns: all, indexes: ['idx_escalations_group_dept'] }).status, 'ok');
});

test('ESC-DDL: escSchemaRead_ is one metered read of the live columns + index names', function () {
  let sqlSeen = '', metered = null;
  const prev = h.ctx.neonNoteEgress_;
  h.ctx.neonNoteEgress_ = function (n, label) { metered = label; };
  try {
    const conn = { createStatement: function () { return {
      executeQuery: function (sql) { sqlSeen = sql; let d = false;
        return { next: function () { if (d) return false; d = true; return true; },
          getString: function () { return JSON.stringify({ cols: ['id', 'group_id'], idx: ['escalations_pkey'], acols: ['id', 'department'] }); }, close: function () {} }; },
      close: function () {} }; } };
    const r = JSON.parse(JSON.stringify(h.call('escSchemaRead_', conn)));
    assert.deepEqual(r, { columns: ['id', 'group_id'], indexes: ['escalations_pkey'], activityColumns: ['id', 'department'] });   // ESC-D1
    assert.match(sqlSeen, /information_schema\.columns/);
    assert.match(sqlSeen, /pg_indexes/);
    assert.equal(metered, 'escalations');
  } finally { h.ctx.neonNoteEgress_ = prev; }
});

// ESC-DDL2 (sync-docs 2026-10-01): esc-schema is only as good as its list.
// Every column escEnsureTable_ adds with ADD COLUMN must be in
// ESC_REQUIRED_COLUMNS_, or the Health row reads ok while a column the
// verbs depend on is missing.
test('ESC-DDL2: every ADD COLUMN in escEnsureTable_ is in its table\'s required list', function () {
  const d = ddlConn(null);
  h.call('escEnsureTable_', d.conn);
  const added = { escalations: [], escalation_activity: [] };
  d.ran.forEach(function (q) {
    const m = /ALTER TABLE\s+([a-z_]+)\s+ADD COLUMN IF NOT EXISTS\s+([a-z_][a-z0-9_]*)/i.exec(q);
    if (m) (added[m[1]] = added[m[1]] || []).push(m[2]);
  });
  assert.ok(added.escalations.length >= 5, 'the sweep saw the migration: ' + added.escalations.join(','));
  assert.deepEqual(Object.keys(added).sort(), ['escalation_activity', 'escalations'], 'no third table grew a column unchecked');
  const missing = added.escalations.filter(function (c) { return Array.from(h.ctx.ESC_REQUIRED_COLUMNS_).indexOf(c) === -1; })
    .concat(added.escalation_activity.filter(function (c) {
      return Array.from(h.ctx.ESC_REQUIRED_ACTIVITY_COLUMNS_).indexOf(c) === -1; }).map(function (c) { return 'escalation_activity.' + c; }));
  assert.deepEqual(missing, [], 'add these to ESC_REQUIRED_COLUMNS_ / ESC_REQUIRED_ACTIVITY_COLUMNS_ so the esc-schema Health row checks them');
});

// ── AC-5 / ESC-D2 (broad-scan 2026-10-01) ──────────────────────────────────

test('AC-5: the schema DDL runs ONCE per execution and is cached across executions; a failed column DDL is never cached', function () {
  h.ctx.ESC_SCHEMA_ENSURED_ = false;
  h.state.cache.clear();
  const d = ddlConn(null);
  h.call('escEnsureTableOnce_', d.conn);
  const first = d.ran.length;
  assert.ok(first >= 8, 'the full DDL ran once');
  h.call('escEnsureTableOnce_', d.conn);
  assert.equal(d.ran.length, first, 'pre-fix: every list load and card expand re-ran ~11 statements');

  h.ctx.ESC_SCHEMA_ENSURED_ = false;   // a NEW execution, same cache
  h.call('escEnsureTableOnce_', d.conn);
  assert.equal(d.ran.length, first, 'the cache flag spans executions');

  h.ctx.ESC_SCHEMA_ENSURED_ = false;
  h.state.cache.clear();
  const bad = ddlConn(/ADD COLUMN IF NOT EXISTS group_id/);
  h.call('escEnsureTableOnce_', bad.conn);
  assert.equal(h.ctx.ESC_SCHEMA_ENSURED_, false, 'a failed migration is retried by the next call');
  const n = bad.ran.length;
  h.call('escEnsureTableOnce_', bad.conn);
  assert.ok(bad.ran.length > n);
  h.ctx.ESC_SCHEMA_ENSURED_ = false;
  h.state.cache.clear();
});

test('ESC-D2: escOpenWriteConn_ bounds every statement and never touches the lock; escTakeWriteLock_ closes the conn when busy', function () {
  const timeouts = [];
  let closed = 0;
  const stmt = function () { return { setQueryTimeout: queryTimeout(function (s) { timeouts.push(s); }), execute: function () {}, close: function () {} }; };
  const raw = { prepareStatement: stmt, createStatement: stmt, setAutoCommit: function () {}, commit: function () {},
                rollback: function () {}, close: function () { closed++; } };
  const saved = { conn: h.ctx.getDashboardNeonConn_, lock: h.ctx.LockService };
  let lockTaken = 0;
  h.ctx.getDashboardNeonConn_ = function () { return raw; };
  h.ctx.LockService = { getScriptLock: function () { lockTaken++; return { tryLock: function () { return false; }, releaseLock: function () {} }; } };
  h.ctx.ESC_SCHEMA_ENSURED_ = true;
  try {
    const conn = h.call('escOpenWriteConn_');
    assert.equal(lockTaken, 0, 'the connect and the schema check happen OUTSIDE the script lock');
    conn.prepareStatement('SELECT 1');
    conn.createStatement();
    assert.deepEqual(timeouts, [30, 30], 'every escalation statement carries setQueryTimeout');
    assert.throws(function () { h.call('escTakeWriteLock_', conn, 15000); }, /Another escalation write is in progress/);
    assert.equal(closed, 1, 'a busy lock closes the already-open connection');
    h.ctx.getDashboardNeonConn_ = function () { return null; };
    assert.throws(function () { h.call('escOpenWriteConn_'); }, /not configured\/reachable/);
  } finally {
    h.ctx.getDashboardNeonConn_ = saved.conn;
    h.ctx.LockService = saved.lock;
    h.ctx.ESC_SCHEMA_ENSURED_ = false;
  }
});

test('ESC-D2: every escalation write verb connects BEFORE it takes the lock (source sweep)', function () {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script',
    'department-dashboard', 'Escalations.gs'), 'utf8');
  const opens = src.match(/var conn = escOpenWriteConn_\(\);[^\n]*\n\s*var lock = escTakeWriteLock_\(conn, \d+\);/g) || [];
  assert.equal(opens.length, 15, 'the 15 write verbs (ESC-C2 added backfillEscalationCommentGaps)');
  const bareLocks = (src.match(/LockService\.getScriptLock\(\)/g) || []).length;
  assert.equal(bareLocks, 1, 'the only getScriptLock is inside escTakeWriteLock_ -- a verb taking the lock '
    + 'before its connect would hold it across an unbounded JDBC connect again');
});

// AC-3 (broad-scan 2026-10-01, incl. PC-11): eight escalation entry points and
// getDeptDayAbandons used the bare `role === 'none'` DENYlist CLAUDE.md forbids
// -- safe only while every non-manager role happens to carry an empty
// `departments`. An UNRECOGNIZED role with a dept list is the shape that would
// have walked through; the allowlist refuses it before any read.
test('AC-3: an unrecognized role carrying departments reaches none of the nine entry points', function () {
  const log = { writes: [] };
  const odd = { email: 'odd@x.com', role: 'auditor', department: 'CSR', departments: ['CSR'] };
  installReview(odd, { status: 'pending', department: 'CSR', caller: 'c', patientName: 'p',
    trx: 't', area: '', reason: 'r', source: 'manual' }, log);
  ['getEscalations', 'getEscalationActivity', 'resolveEscalation', 'reopenEscalation',
   'startEscalation', 'approveEscalation', 'rejectEscalation', 'updateEscalationComment'].forEach(function (fn) {
    assert.throws(function () { h.call(fn, { id: 'e1', resolution: 'x', reason: 'x', comment: 'x' }); },
      /^Error: Not authorized\.$/, fn);
  });
  assert.equal((log.reads || []).length, 0, 'refused before any Neon read');
  assert.equal(log.writes.length, 0);

  const fs = require('fs'), path = require('path');
  const dash = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
  assert.doesNotMatch(fs.readFileSync(path.join(dash, 'Escalations.gs'), 'utf8'), /role === 'none'/,
    'Escalations.gs gates on the allowlist only');
  const inb = fs.readFileSync(path.join(dash, 'InboundReport.gs'), 'utf8');
  const body = inb.slice(inb.indexOf('function getDeptDayAbandons('), inb.indexOf('function getDeptDayAbandons(') + 600);
  assert.match(body, /assertManagerOrAdmin_\(user\)/, 'PC-11: getDeptDayAbandons uses the allowlist');
  assert.doesNotMatch(body, /role === 'none'/);
});

// ESC-D3 (broad-scan 2026-10-01): the shared-field edit lands on every copy, so
// the pending-only guard must hold for every copy, not just the clicked one.
test('ESC-D3: editing a pending copy is refused when a linked sibling is started or resolved; removed copies do not block', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 3,
                       notPending: [['Power', 'resolved']] }, log);
  assert.throws(function () { h.call('updateEscalation', { id: 'e1', reason: 'corrected' }); },
    /a linked copy is no longer pending: Power \(resolved\)/);
  assert.equal(log.writes.length, 0, 'nothing written');
  const probe = (log.reads || []).filter(function (r) { return r.sql.indexOf('SELECT department, status FROM') === 0; })[0];
  assert.ok(probe, 'the sibling statuses were checked');
  assert.match(probe.sql, /status NOT IN \('pending', 'removed'\)/, 'a removed copy never blocks the edit');
  assert.deepEqual(Array.from(probe.params), ['g1', 'e1']);
  // Every sibling pending (or removed): the edit goes through, as before.
  const log2 = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 3 }, log2);
  h.call('updateEscalation', { id: 'e1', reason: 'corrected' });
  assert.equal(log2.writes.filter(function (w) { return w.sql.indexOf('UPDATE escalations') === 0; }).length, 1);
});

// ESC-D4 (broad-scan 2026-10-01): a single-copy delete of the LAST active copy
// would leave a group holding only removed copies (the state Remove refuses to
// create); and the delete-all audit listed only the NOT-removed depts.
test('ESC-D4: deleting the last active copy alone is refused; a removed copy or one with an active sibling deletes alone', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 2, activeOthers: 0 }, log);
  assert.throws(function () { h.call('deleteEscalation', { id: 'e1' }); }, /last active copy.*Delete all linked copies instead/);
  assert.equal(log.writes.length, 0);
  // allLinked is the way through.
  const log2 = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 2, activeOthers: 0, groupDepts: ['CSR', 'Power'] }, log2);
  h.ctx.logReportUsage_ = function () {};
  assert.equal(h.call('deleteEscalation', { id: 'e1', allLinked: true }).deleted, 2);
  // A REMOVED copy deletes alone even when it is the only removed one.
  const log3 = { writes: [] };
  installMove(ADMIN, { status: 'removed', department: 'Power', reason: 'r', groupId: 'g1', groupSize: 2, activeOthers: 1 }, log3);
  assert.equal(h.call('deleteEscalation', { id: 'e1' }).deleted, 1);
  // A standalone escalation is never refused.
  const log4 = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r' }, log4);
  assert.equal(h.call('deleteEscalation', { id: 'e1' }).deleted, 1);
});

test('ESC-D4: the delete-all audit reads EVERY copy\'s department, removed copies included', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 3,
                       activeOthers: 1, groupDepts: ['CSR', 'Power', 'Sales'] }, log);
  const usage = [];
  h.ctx.logReportUsage_ = function (report, dept) { usage.push(dept); };
  h.call('deleteEscalation', { id: 'e1', allLinked: true });
  const q = (log.reads || []).filter(function (r) { return r.sql.indexOf('SELECT department FROM escalations WHERE group_id = ?') === 0; })[0];
  assert.ok(q);
  assert.doesNotMatch(q.sql, /status <> 'removed'/, 'the audit query keeps removed copies');
  assert.equal(usage[0], 'CSR + Power + Sales');
});

// ESC-D1 (broad-scan 2026-10-01): the shared thread tagged every entry with the
// copy's CURRENT department, so after a Move every earlier comment / start /
// resolve read as written by the new department. The entry now records the
// department at WRITE time; old rows are backfilled from the move history.
test('ESC-D1: every activity row records the copy\'s department at write time, in the same statement', function () {
  const log = { writes: [] };
  installMove(ADMIN, { status: 'pending', department: 'CSR', reason: 'r' }, log);
  h.call('moveEscalation', { id: 'e1', department: 'Sales', note: 'wrong queue' });
  const act = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; });
  assert.equal(act.length, 1);
  assert.match(act[0].sql, /\(id, escalation_id, action, actor, detail, department, at\)/);
  // ESC-C1: `at` is the statement's time, so two entries in one transaction keep their order.
  assert.match(act[0].sql, /\(SELECT department FROM escalations WHERE id = \?\), clock_timestamp\(\)\)$/);
  assert.equal(act[0].params[5], 'e1', 'the dept is read for THIS copy, inside the caller\'s transaction');
  // The move UPDATE precedes the reassigned entry, so that one entry carries the NEW dept.
  const order = log.writes.map(function (w) { return w.sql.slice(0, 30); });
  assert.ok(order.indexOf('UPDATE escalations SET departm') < order.findIndex(function (s) { return s.indexOf('INSERT INTO escalation_activit') === 0; }));
});

test('ESC-D1: the live thread AND the outage snapshot read the RECORDED dept, falling back to the copy\'s only for an unfilled row', function () {
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'Escalations.gs'), 'utf8');
  const tagged = src.match(/COALESCE\(a\.department, e\.department\) AS department/g) || [];
  assert.equal(tagged.length, 2, 'getEscalationActivity (linked) + the snapshot thread refresh');
  assert.doesNotMatch(src, /a\.detail, e\.department,/, 'the live-dept tag is gone from the thread query');
  assert.doesNotMatch(src, /"e\.department, \(e\.status = 'removed'\) AS removed "/, 'and from the snapshot query');
});

test('ESC-D1: escEnsureTable_ adds the column and backfills NULL rows from the move history; a failed backfill never fails the schema', function () {
  const d = ddlConn(null);
  const res = JSON.parse(JSON.stringify(h.call('escEnsureTable_', d.conn)));
  assert.ok(d.ran.indexOf('ALTER TABLE escalation_activity ADD COLUMN IF NOT EXISTS department text') !== -1);
  const bf = d.ran.filter(function (q) { return /^UPDATE escalation_activity a SET department/.test(q); })[0];
  assert.ok(bf, 'the backfill ran');
  assert.match(bf, /WHERE a\.department IS NULL$/, 'idempotent: only unfilled rows');
  assert.match(bf, /r\.action = 'reassigned' AND r\.at > a\.at ORDER BY r\.at ASC LIMIT 1/, 'the dept BEFORE the earliest later move');
  assert.ok(bf.indexOf("split_part(r.detail, ' → ', 1)") !== -1, 'the <from> side of "<from> → <to>"');
  assert.equal(res.activityOk, true);
  const d2 = ddlConn(/^UPDATE escalation_activity/);
  const res2 = JSON.parse(JSON.stringify(h.call('escEnsureTable_', d2.conn)));
  assert.equal(res2.activityOk, true, 'the read-time fallback covers an unfilled row');
  const d3 = ddlConn(/ALTER TABLE escalation_activity/);
  assert.equal(JSON.parse(JSON.stringify(h.call('escEnsureTable_', d3.conn))).activityOk, false,
    'a missing column IS load-bearing -- the schema flag is not cached');
  assert.ok(!d3.ran.some(function (q) { return /^UPDATE escalation_activity/.test(q); }), 'no backfill without the column');
});

test('ESC-D1: esc-schema warns on a missing activity column; the memo key (v2) carries both lists; the seed backfill tags its rows', function () {
  const f = h.fn('escSchemaVerdict_');
  const cols = ['id', 'group_id', 'removed_by', 'removed_at', 'removed_reason', 'status_before_removal'];
  const idx = ['idx_escalations_group_dept'];
  const bad = JSON.parse(JSON.stringify(f({ columns: cols, indexes: idx, activityColumns: ['id', 'detail'] })));
  assert.equal(bad.status, 'warn');
  assert.match(bad.value, /escalation_activity\.department/);
  assert.equal(f({ columns: cols, indexes: idx, activityColumns: ['id', 'department'] }).status, 'ok');
  assert.equal(f({ columns: cols, indexes: idx, activityColumns: [] }).status, 'ok', 'no trail table yet: created on the next write');
  assert.equal(h.call('escSchemaCacheKey_'),
    'escSchema:v2:group_id,removed_by,removed_at,removed_reason,status_before_removal|department');
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'Escalations.gs'), 'utf8');
  const seeds = src.match(/INSERT INTO escalation_activity \(id, escalation_id, action, actor, at, detail, department\)/g) || [];
  assert.equal(seeds.length, 3, 'backfillEscalationActivity\'s created + resolved seeds and ESC-C2\'s comment backfill carry e.department');
});

// F44 (broad-scan 2026-10-14): the Neon session runs in UTC. `x::text` on the
// server-stamped instants rendered them in UTC and the client printed the
// digits (a 10:30 AM Central resolve read 15:30), and CURRENT_DATE rolled to
// tomorrow at ~7 PM Central, so the badge counted rows overdue hours before
// their cards' ⚑.
test('F44: "overdue" uses the SCRIPT zone\'s date, never the DB session\'s CURRENT_DATE', function () {
  const RealDate = h.ctx.Date;
  // 8:30 PM Central on Oct 14 is already Oct 15 in UTC.
  const fixed = new RealDate('2026-10-15T01:30:00Z').getTime();
  class FakeDate extends RealDate {
    constructor() { if (arguments.length) super(...arguments); else super(fixed); }
    static now() { return fixed; }
  }
  h.ctx.Date = FakeDate;
  let sql;
  try { sql = h.call('escOverdueSql_'); } finally { h.ctx.Date = RealDate; }
  assert.equal(sql, "(DATE '2026-10-14' - occurred_at::date) >= 3");
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../apps-script/department-dashboard/Escalations.gs'), 'utf8');
  assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ''), /CURRENT_DATE/, 'no live SQL reads the session date');
});

test('F44: server-stamped instants render as script-zone wall clock; the typed occurred_at is untouched', function () {
  assert.equal(h.call('escLocalTsSql_', 'a.at'),
    "to_char(a.at AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD HH24:MI:SS.US')");
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../apps-script/department-dashboard/Escalations.gs'), 'utf8');
  ['created_at', 'resolved_at', 'removed_at'].forEach(function (c) {
    assert.doesNotMatch(src, new RegExp('\\b' + c + '::text'), c + ' is never rendered in the session zone');
  });
  assert.doesNotMatch(src, /\bat::text AS at/, 'activity `at` is never rendered in the session zone');
  assert.match(src, /occurred_at::text AS occurred_at/, 'the typed wall clock keeps its round-trip');
});

// ── ESC-C1..C4 (owner 2026-11-02): resolve-time comments stay in the thread ──
test('ESC-C1: a comment given when resolving goes into the Activity thread BEFORE the resolved entry; no comment, no entry', function () {
  const log = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', departments: ['CSR'], email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log);
  h.state.userEmail = 'mgr@x.com';
  h.call('resolveEscalation', { id: 'e1', resolution: 'called back', comments: '  spoke to the caller  ' });
  const acts = log.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; });
  assert.deepEqual(acts.map(function (w) { return w.params[2]; }), ['comment', 'resolved'], 'the comment first, then resolved');
  assert.equal(acts[0].params[3], 'mgr@x.com', 'credited to the resolver');
  assert.equal(acts[0].params[4], 'spoke to the caller', 'the cleaned text');
  const log2 = { writes: [] };
  installReview({ role: 'manager', department: 'CSR', departments: ['CSR'], email: 'mgr@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r' }, log2);
  h.call('resolveEscalation', { id: 'e1', resolution: 'called back' });
  assert.deepEqual(log2.writes.filter(function (w) { return w.sql.indexOf('INSERT INTO escalation_activity') === 0; })
    .map(function (w) { return w.params[2]; }), ['resolved']);
});

test('ESC-C1: every activity row is stamped clock_timestamp(), so two entries in one transaction keep their order', function () {
  const src = fs.readFileSync(path.join(__dirname, '../../apps-script/department-dashboard/Escalations.gs'), 'utf8');
  const body = src.slice(src.indexOf('function escAppendActivity_'), src.indexOf('function escAppendActivity_') + 1200);
  assert.match(body, /clock_timestamp\(\)/, 'now() is the TRANSACTION start -- the comment and resolved rows would tie');
});

test('ESC-C2: the gap check and the backfill are ADMIN-ONLY and share ONE predicate; the backfill credits the resolver just before the resolve', function () {
  const src = fs.readFileSync(path.join(__dirname, '../../apps-script/department-dashboard/Escalations.gs'), 'utf8');
  const fn = function (name) { const a = src.indexOf('function ' + name + '('); return src.slice(a, src.indexOf('\n}\n', a)); };
  ['previewEscalationCommentGaps', 'backfillEscalationCommentGaps'].forEach(function (n) {
    assert.match(fn(n), /^function \w+\(\) \{\n  assertAdmin_\(\);/, n + ' opens with the admin gate');
    assert.match(fn(n), /ESC_COMMENT_GAP_WHERE_/, n + ' uses the shared predicate (preview and backfill can never disagree)');
  });
  assert.ok(!/Logger\.log\([^)]*comments\b(?!\))/.test(fn('previewEscalationCommentGaps').replace(/length\(e\.comments\)/g, '')),
    'the preview never logs comment TEXT (PHI)');
  assert.match(h.ctx.ESC_COMMENT_GAP_WHERE_, /NOT EXISTS \(SELECT 1 FROM escalation_activity a WHERE a\.escalation_id = e\.id AND a\.action IN \('comment', 'resolved'\) AND a\.detail = e\.comments\)/);
  const bf = fn('backfillEscalationCommentGaps');
  assert.match(bf, /COALESCE\(NULLIF\(e\.resolved_by, ''\), e\.created_by\)/);
  assert.match(bf, /COALESCE\(e\.resolved_at, e\.created_at, now\(\)\) - interval '1 millisecond'/);
  // the gate itself
  h.ctx.resolveUser_ = function () { return { role: 'manager', department: 'CSR', departments: ['CSR'], email: 'mgr@x.com' }; };
  assert.throws(function () { h.call('previewEscalationCommentGaps'); }, /admin/i);
  assert.throws(function () { h.call('backfillEscalationCommentGaps'); }, /admin/i);
});

test('ESC-C4: deleting ONE linked copy moves its comments onto a surviving copy (tagged with the deleted dept) before the delete', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 3, activeOthers: 2,
      groupDepts: ['CSR', 'Sales'], groupIds: ['e2', 'e3'] }, log);
  h.ctx.logReportUsage_ = function () {};
  const res = JSON.parse(JSON.stringify(h.call('deleteEscalation', { id: 'e1' })));
  assert.equal(res.commentsKeptOn, 'e2');
  const sqls = log.writes.map(function (w) { return w.sql; });
  assert.match(sqls[0], /^UPDATE escalation_activity SET escalation_id = \?, department = COALESCE\(department, \?\) WHERE escalation_id = \? AND action = 'comment'$/);
  assert.deepEqual(log.writes[0].params, ['e2', 'CSR', 'e1']);
  assert.deepEqual(sqls.slice(1), ['DELETE FROM escalation_activity WHERE escalation_id = ?', 'DELETE FROM escalations WHERE id = ?']);
  const probe = (log.reads || []).filter(function (r) { return /^SELECT id FROM escalations WHERE group_id = \? AND id <> \?/.test(r.sql); })[0];
  assert.ok(probe, 'the survivor probe ran');
  assert.match(probe.sql, /ORDER BY \(status = 'removed'\), created_at, id/, 'an active copy is preferred over a removed one');
  assert.equal(log.commits, 1, 'the move and the delete are one transaction');
});

test('ESC-C4: a STANDALONE delete and a delete-ALL move nothing (there is no thread left to keep)', function () {
  const log = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' }, { status: 'pending', department: 'CSR', reason: 'r' }, log);
  h.ctx.logReportUsage_ = function () {};
  assert.ok(!h.call('deleteEscalation', { id: 'e1' }).commentsKeptOn);
  assert.ok(!log.writes.some(function (w) { return /^UPDATE escalation_activity/.test(w.sql); }));
  const log2 = { writes: [] };
  installMove({ role: 'admin', email: 'admin@x.com' },
    { status: 'pending', department: 'CSR', reason: 'r', groupId: 'g1', groupSize: 2, groupDepts: ['CSR', 'Sales'], groupIds: ['e2'] }, log2);
  h.call('deleteEscalation', { id: 'e1', allLinked: true });
  assert.ok(!log2.writes.some(function (w) { return /^UPDATE escalation_activity/.test(w.sql); }));
});

test('ESC-C3: the list carries the latest comments (group-wide, capped, oldest-first) + a count; the snapshot does not store them', function () {
  const sql = h.call('escCardCommentsSql_');
  assert.match(sql, /a\.action = 'comment' AND \(e2\.id = e\.id OR \(e\.group_id IS NOT NULL AND e2\.group_id = e\.group_id\)\)/);
  assert.match(sql, /ORDER BY a\.at DESC LIMIT 3\) c\) AS card_comments/);
  assert.match(sql, /ORDER BY c\.at ASC/);
  assert.match(sql, /left\(a\.detail, 600\)/);
  assert.match(sql, /AS comment_count$/);
  const packed = h.call('escSnapshotChunk_', [{ id: 'e1', comments: 'x', card_comments: [{ detail: 'y' }], comment_count: 1 }]);
  const rows = JSON.parse(packed.chunks.join(''));
  assert.deepEqual(rows, [{ id: 'e1', comments: 'x' }]);
});

test('ESC-C3: the card renders author, time, a dept tag on a linked row, a cut marker, and "View all N" only when the thread holds more', function () {
  const src = fs.readFileSync(path.join(__dirname, '../../apps-script/department-dashboard/script-10-escalations.html'), 'utf8');
  const start = src.indexOf('  function escCardCommentsHtml_(r)');
  const end = src.indexOf('\n  }\n', start) + 4;
  const fmt = src.slice(src.indexOf('  function escFmtWhen_(s)'), src.indexOf('\n  }\n', src.indexOf('  function escFmtWhen_(s)')) + 4);
  const ctx = { escapeHtml: function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); } };
  vm.runInNewContext(src.slice(start, end) + fmt + '\nthis.f = escCardCommentsHtml_;', ctx);
  const one = ctx.f({ id: 'e1', card_comments: [{ actor: 'a@x.com', at: '2026-11-02 09:15:00', detail: 'left <vm>', cut: false, department: 'CSR' }], comment_count: 1 });
  assert.match(one, /a@x\.com &middot; 11\/02\/2026 09:15/);
  assert.match(one, /left &lt;vm>/, 'escaped');
  assert.ok(!/esc-comments-all/.test(one), 'no "View all" when everything is shown');
  assert.ok(!/esc-timeline-dept/.test(one), 'no dept tag on a standalone escalation');
  const many = ctx.f({ id: 'e1', linked: [{ department: 'Sales' }], comment_count: 5,
    card_comments: [{ actor: 'a', at: '2026-11-02 09:15:00', detail: 'x', cut: true, department: 'Sales' }] });
  assert.match(many, /View all 5 in Activity/);
  assert.match(many, /data-id="e1"/);
  assert.match(many, /x&hellip;/);
  assert.match(many, /esc-timeline-dept">Sales/);
  assert.match(ctx.f({ id: 'e1', comments: 'old field' }), /<strong>Comments:<\/strong> old field/, 'falls back to the row field');
  assert.equal(ctx.f({ id: 'e1' }), '');
});
