'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// Coaching / turnover-suggestion engine, Phase 1 (dark). The pure gates are
// the point here: the half-the-team-rate RATIO (owner ruling after the first
// live preview -- ring-level data makes any fixed floor near 50% fire on
// everyone) AND the behind-team points floor AND missed-volume, over
// computeSummary_-shaped rows; TEAM_AVG_EXCLUDES out of both the team
// aggregate and candidacy. previewCoachingFlags is exercised with stubbed
// computeSummary_ / dept / holiday plumbing (its own compute is pinned by the
// dept-summary suite).

const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Coaching.gs'] });
// The engines read the calendar (WKE-1, no-weekend-email.test.js); here every day is a working day.
h.ctx.isNonWorkingDay_ = function () { return false; };

function row(agent, answered, missed, opts) {
  opts = opts || {};
  return {
    agent: agent,
    matchedViaRoster: opts.roster !== false,
    totalAnswered: answered,
    totalMissed: missed,
    totalRung: answered + missed,
  };
}

test('coaching: all three gates must hold — a qualifying agent is flagged with rate/team/ratio detail', function () {
  // Team aggregate INCLUDES the candidate (only TEAM_AVG_EXCLUDES leave it):
  // (180+170+15)/(200+200+70) = 365/470 = 77.66%. Low answers 15/70 = 21.4%,
  // i.e. 27.6% as often as the team — under the half-the-team ratio gate.
  const rows = [row('Anna', 180, 20), row('Bob', 170, 30), row('Low', 15, 55)];
  const flags = h.call('computeCoachingFlags_', rows, []);
  assert.equal(flags.length, 1);
  const f = flags[0];
  assert.equal(f.agent, 'Low');
  assert.equal(f.ratePct, 21.4, '15/70');
  assert.equal(f.teamRatePct, 77.7, 'team aggregate includes the candidate');
  assert.equal(f.gapPts, 56.2, 'gap behind team (77.66 - 21.43, rounded once)');
  assert.equal(f.teamRatioPct, 27.6, 'answers ~28% as often as the team');
  assert.equal(f.missed, 55);
});

test('CO-1: a flat answer-% gate flags anyone under the floor, whatever the team does -- and only them', function () {
  // A struggling team (all near 30%): the relative gates flag nobody; a 35% floor flags everyone under it with enough misses.
  const rows = [row('Anna', 30, 70), row('Bob', 40, 60), row('Cal', 2, 8)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0, 'team-relative: nobody');
  const flags = JSON.parse(JSON.stringify(h.call('computeCoachingFlags_', rows, [], { flatRatePct: 35, minMissed: 20 })));
  assert.deepEqual(flags.map((f) => [f.agent, f.ratePct, f.flatRatePct]), [['Anna', 30, 35]],
    'Bob is above the floor; Cal is under it but below the missed-rings gate');
  // A team that answered nothing still has a floor to compare with.
  const zero = JSON.parse(JSON.stringify(h.call('computeCoachingFlags_', [row('Z', 0, 30)], [], { flatRatePct: 10, minMissed: 20 })));
  assert.deepEqual(zero.map((f) => [f.agent, f.teamRatioPct]), [['Z', 0]]);
});

test('CO-2: the coaching emails carry the flags as a table -- escaped, with the bar, the team and the floor', function () {
  const h2 = loadGas({ files: ['Config.gs', 'Util.gs', 'EmailKit.gs', 'Coaching.gs'] });
  const t = JSON.parse(JSON.stringify(h2.call('coachingFlagTable_', [
    { agent: '<Low>', dept: 'CSR', ratePct: 21.4, teamRatePct: 77.7, teamRatioPct: 27.6, gapPts: 56.2, missed: 55, rung: 70 },
    { agent: 'Flat', dept: 'Sales', ratePct: 30, teamRatePct: 31, teamRatioPct: 96.8, gapPts: 1, missed: 70, rung: 100, flatRatePct: 35 },
  ], true, 'Flagged agents')));
  assert.deepEqual(t.cols.map((c) => c.label), ['Agent', 'Answered', 'Team', 'Missed']);
  assert.match(t.rows[0][0], /&lt;Low&gt;.*CSR/);
  assert.match(t.rows[0][1], /21\.4%.*<table/);
  assert.match(t.rows[0][2], /77\.7%.*28% as often · 56\.2 pts behind/);
  assert.match(t.rows[1][2], /below the 35% floor/);
  const html = h2.call('ekNoticeHtml_', { title: 'x', table: t });
  assert.match(html, /FLAGGED AGENTS|Flagged agents/);
  assert.match(html, /&lt;Low&gt;/);
  assert.equal(h2.call('ekTableHtml_', 'x', [], []), '', 'no rows, no table');
});

test('coaching: the volume gate blocks a low-rate agent under the missed floor', function () {
  // 5/15 = 25% answered — terrible, but only 15 missed rings (< 20).
  const rows = [row('Anna', 180, 20), row('Quiet', 5, 15)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0);
});

test('coaching: the RATIO gate spares an agent who is behind but answers more than half as often as the team', function () {
  // Mid 55% vs a team of 86.8% -- 63% as often, i.e. behind by 32 points yet
  // clearly participating. The old absolute-50% floor would have flagged
  // nothing here either, but for the wrong reason (it sat above every real
  // team rate); this pins the gate that now does the work.
  const rows = [row('Anna', 900, 100), row('Mid', 55, 45)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0);
  // Drop to 40% of the team rate and the same agent IS flagged.
  const worse = [row('Anna', 900, 100), row('Mid', 30, 70)];
  const flags = h.call('computeCoachingFlags_', worse, []);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].agent, 'Mid');
});

test('coaching: ring-level reality — a whole team under 50% produces NO flags on its own', function () {
  // The measured shape of this install (team aggregates 17-49%): a fixed
  // absolute floor near 50% would flag every agent in every dept. Ratios do
  // not, because everyone here answers about as often as everyone else.
  const rows = [row('A', 40, 60), row('B', 38, 62), row('C', 42, 58)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0);
});

test('coaching: the points floor still blocks noise when HALF the team rate is a tiny gap', function () {
  // Team 3.5%: B answers 1% -- 29% as often (past the ratio gate) but only
  // 2.5 points behind, which is noise. The absolute floor holds the line.
  const rows = [row('A', 6, 94), row('B', 1, 99)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0);
});

test('coaching: a team that answers nothing yields no flags (no baseline to be half of)', function () {
  const rows = [row('A', 0, 50), row('B', 0, 60)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0);
});

test('coaching: the relative gate blocks a struggling agent on a struggling team', function () {
  // Everyone ~45% — Low is not 5 pts behind the team, so no flag (team
  // problem, not a person problem).
  const rows = [row('A', 45, 55), row('B', 46, 54), row('C', 44, 56)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0);
});

test('coaching: TEAM_AVG_EXCLUDES leaves both the team aggregate and candidacy', function () {
  // Manager Robin has awful numbers; excluded, so (a) he is never flagged and
  // (b) the team rate is computed without him — which is what pushes Low over
  // the relative gate.
  const rows = [row('Anna', 180, 20), row('Robin Choudhury', 5, 95), row('Low', 25, 45)];
  const withEx = h.call('computeCoachingFlags_', rows, ['Robin Choudhury']);
  assert.deepEqual(Array.from(withEx.map(function (f) { return f.agent; })), ['Low']);
  const without = h.call('computeCoachingFlags_', rows, []);
  assert.ok(without.some(function (f) { return f.agent === 'Robin Choudhury'; }),
    'un-excluded, the manager row would be flagged — the exclusion is doing the work');
});

test('coaching: non-roster rows and zero-activity rows are ignored', function () {
  const rows = [row('Floater', 10, 60, { roster: false }), row('Idle', 0, 0), row('Anna', 180, 20)];
  assert.equal(h.call('computeCoachingFlags_', rows, []).length, 0);
});

test('coaching: window walks back over weekends and holidays', function () {
  // 2026-07-20 is a Monday. 10 working days back with 2026-07-10 (Fri) a
  // holiday: to=07-20, then 07-17..13 (5), 07-10 skipped (holiday), 07-09..07
  // (3), 07-06 (Mon) = 10th.
  const win = h.call('coachingWindowFromLatest_', '2026-07-20', 10, function (iso) {
    return iso === '2026-07-10';
  });
  assert.equal(win.to, '2026-07-20');
  assert.equal(win.from, '2026-07-06');
  // A Sunday latest steps back to Friday first.
  const win2 = h.call('coachingWindowFromLatest_', '2026-07-19', 5, function () { return false; });
  assert.equal(win2.to, '2026-07-17');
  assert.equal(win2.from, '2026-07-13');
});

test('#81: the coaching window steps over an ALL-department exception day (not a one-department one)', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const install = (exc) => {
    h.state.props.SPREADSHEET_ID = 'fake';
    h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
      'Exception Days': [['Date', 'Departments', 'Reason', 'Active', 'Added By', 'Added At']].concat(exc) } });
    h.state.cache.clear();
  };
  const realLatest = h.ctx.getLatestDataDate;
  h.ctx.getLatestDataDate = function () { return '2026-07-20'; };
  try {
    install([['2026-07-10', '', '8x8 outage', 'TRUE']]);
    assert.equal(h.call('coachingCurrentWindow_').from, '2026-07-06', 'same walk as a holiday on 07-10');
    install([['2026-07-10', 'CSR', 'CSR only', 'TRUE']]);
    assert.equal(h.call('coachingCurrentWindow_').from, '2026-07-07', 'a one-department day is still a company workday');
  } finally {
    h.ctx.getLatestDataDate = realLatest;
    delete h.state.spreadsheet;
    h.state.cache.clear();
  }
});

test('coaching: previewCoachingFlags is admin-gated, scans every dept best-effort, stamps dept on each flag', function () {
  h.state.userEmail = 'admin@x.com';
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  // Auth.gs isn't loaded — stub the resolver assertAdmin_ leans on.
  h.ctx.resolveUser_ = function () {
    return { email: h.state.userEmail, role: h.state.userEmail === 'admin@x.com' ? 'admin' : 'none' };
  };
  h.ctx.getLatestDataDate = function () { return '2026-07-20'; };
  h.ctx.getAllDepartments_ = function () { return ['CSR', 'Sales', 'Broken']; };
  h.ctx.getTeamAvgExcludes_ = function () { return []; };
  h.ctx.computeSummary_ = function (dept) {
    if (dept === 'Broken') throw new Error('boom');
    if (dept === 'CSR') return { rows: [row('Anna', 180, 20), row('Low', 15, 55)] };
    return { rows: [row('Sane', 90, 10)] };
  };
  const out = h.call('previewCoachingFlags');
  assert.equal(out.available, true);
  assert.deepEqual(JSON.parse(JSON.stringify(out.window)), { from: '2026-07-07', to: '2026-07-20' },
    '10 business days back from Mon 07-20, no holidays configured');
  assert.equal(out.flags.length, 1);
  assert.equal(out.flags[0].dept, 'CSR');
  assert.equal(out.flags[0].agent, 'Low');
  assert.equal(out.errors.length, 1, 'a throwing dept records an error, not a dead scan');
  assert.equal(out.errors[0].dept, 'Broken');
  assert.equal(out.thresholds.minMissed, 20);
  assert.equal(out.thresholds.maxTeamRatio, 0.5);

  h.state.userEmail = 'stranger@x.com';
  assert.throws(function () { h.call('previewCoachingFlags'); }, /admin/i);
});

// ── F-e: the delivery layer (weekly email + Neon worklist) ─────────────────
//
// Owner rulings pinned here: a SEPARATE worklist (no Escalations write
// anywhere), admin-only email until released, email ONLY on NEW flags,
// recovered open rows reported but never auto-closed.

function makeConn_(openRowsJson, opts) {
  opts = opts || {};
  const conn = {
    sql: [], params: [], committed: 0, rolledBack: 0, closed: false,
    createStatement: function () {
      return {
        execute: function (s) { conn.sql.push(s); },
        executeQuery: function (s) { conn.sql.push(s); return makeRs_(); },
        close: function () {},
      };
    },
    prepareStatement: function (s) {
      conn.sql.push(s);
      const ps = {
        _p: {},
        setString: function (i, v) { ps._p[i] = v; },
        executeQuery: function () { return makeRs_(); },
        execute: function () { conn.params.push({ sql: s, p: ps._p }); },
        executeUpdate: function () {
          conn.params.push({ sql: s, p: ps._p });
          return opts.updateResult === undefined ? 1 : opts.updateResult;
        },
        close: function () {},
      };
      return ps;
    },
    setAutoCommit: function () {},
    commit: function () { conn.committed++; },
    rollback: function () { conn.rolledBack++; },
    close: function () { conn.closed = true; },
  };
  function makeRs_() {
    let n = 0;
    return {
      next: function () { return n++ === 0; },
      getString: function () { return openRowsJson || '[]'; },
      close: function () {},
    };
  }
  return conn;
}

function flag_(dept, agent) {
  return { dept: dept, agent: agent, ratePct: 21.4, teamRatePct: 77.7,
           teamRatioPct: 27.6, gapPts: 56.2, missed: 55, rung: 70, answered: 15 };
}

function installDeliveryStubs_(previewFlags, openRowsJson, connOpts) {
  h.state.props = { ADMIN_EMAILS: 'admin@x.com', DASHBOARD_URL: 'https://app/exec' };
  h.state.sentEmails.length = 0;
  h.ctx.computeCoachingPreview_ = function () {
    return { available: true, window: { from: '2026-07-07', to: '2026-07-20' },
             flags: previewFlags, errors: [], thresholds: {} };
  };
  const conn = makeConn_(openRowsJson, connOpts);
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  return conn;
}

test('coaching delivery: diff splits new / continuing / recovered — recovered rows are NEVER auto-closed', function () {
  const open = [
    { id: 'id-1', department: 'CSR', agent_name: 'Still Bad' },
    { id: 'id-2', department: 'Sales', agent_name: 'Recovered' },
  ];
  const flags = [flag_('CSR', 'Still Bad'), flag_('CSR', 'Brand New')];
  const d = JSON.parse(JSON.stringify(h.call('coachingDeliveryDiff_', flags, open)));
  assert.deepEqual(d.newFlags.map(function (f) { return f.agent; }), ['Brand New']);
  assert.deepEqual(d.continuing.map(function (c) { return c.id; }), ['id-1']);
  assert.deepEqual(d.recoveredOpenRows.map(function (r) { return r.id; }), ['id-2'],
    'reported for the email, and nothing in the run closes it');
  // Same agent name in a DIFFERENT dept is a different key (no cross-dept
  // de-dup — owner ruling, Shamir Alam under investigation).
  const d2 = h.call('coachingDeliveryDiff_', [flag_('Sales', 'Still Bad')], open);
  assert.equal(d2.newFlags.length, 1);
});

test('coaching delivery: a run with a NEW flag inserts, updates the continuing row, commits once, and emails admins', function () {
  const conn = installDeliveryStubs_(
    [flag_('CSR', 'Still Bad'), flag_('CSR', 'Brand New')],
    JSON.stringify([{ id: 'id-1', department: 'CSR', agent_name: 'Still Bad' }]));
  const out = JSON.parse(JSON.stringify(h.call('coachingDeliveryRun_')));
  assert.match(out.result, /^ok 1 new, 1 continuing, 0 recovered-open/);
  assert.match(out.result, /emailed admins/);
  assert.equal(conn.committed, 1, 'one transaction');
  assert.equal(conn.closed, true);
  const inserts = conn.params.filter(function (x) { return /INSERT INTO coaching_flags/.test(x.sql); });
  const updates = conn.params.filter(function (x) { return /UPDATE coaching_flags/.test(x.sql); });
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].p[2], 'CSR');
  assert.equal(inserts[0].p[3], 'Brand New');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].p[10], 'id-1', 'continuing update targets the open row id');
  assert.match(updates[0].sql, /times_flagged = times_flagged \+ 1/);
  assert.equal(h.state.sentEmails.length, 2, 'the admin summary + CSR\'s manager email, HELD for admins (Step 5b)');
  const held = h.state.sentEmails[1];
  assert.equal(held.to, 'admin@x.com', 'the manager email goes to admins only until release');
  assert.match(held.subject, /^\[Held for admins\] Coaching for CSR: 1 agent to talk with/);
  assert.match(held.body, /Held for admins: this is the email CSR's managers/);
  assert.match(held.body, /Brand New: answered/);
  assert.match(out.result, /1 manager email\(s\) held for admins/);
  const mail = h.state.sentEmails[0];
  assert.equal(mail.to, 'admin@x.com', 'admin-only until released (owner ruling)');
  assert.match(mail.body, /Brand New/);
  assert.match(mail.body, /#\/admin\/coaching/, 'deep link to the worklist route');
  assert.match(mail.body, /Admin-only until released/);
});

test('coaching delivery: nothing NEW → no email (continuing flags are not news; quota is shared — B3)', function () {
  installDeliveryStubs_(
    [flag_('CSR', 'Still Bad')],
    JSON.stringify([
      { id: 'id-1', department: 'CSR', agent_name: 'Still Bad' },
      { id: 'id-2', department: 'Sales', agent_name: 'Recovered' },
    ]));
  const out = h.call('coachingDeliveryRun_');
  assert.match(out.result, /^ok 0 new, 1 continuing, 1 recovered-open/);
  assert.match(out.result, /no email \(nothing new\)/);
  assert.equal(h.state.sentEmails.length, 0);
});

test('coaching delivery: Neon down / flags unavailable each skip LOUDLY (OPS-8 bad-word result), never throw', function () {
  installDeliveryStubs_([flag_('CSR', 'X')], '[]');
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  const down = h.call('coachingDeliveryRun_');
  assert.match(down.result, /^skipped \(Neon unreachable/);
  assert.equal(h.state.sentEmails.length, 0, 'no email without a worklist to land cards in');

  h.ctx.computeCoachingPreview_ = function () { return { available: false, reason: 'no DQE data' }; };
  assert.match(h.call('coachingDeliveryRun_').result, /^skipped \(no DQE data\)/);
});

test('coaching delivery: a mid-txn failure rolls back and rethrows into the handler\'s ERROR result', function () {
  const conn = installDeliveryStubs_([flag_('CSR', 'Brand New')], '[]');
  const realPrepare = conn.prepareStatement;
  conn.prepareStatement = function (s) {
    if (/INSERT INTO coaching_flags/.test(s)) throw new Error('disk full');
    return realPrepare(s);
  };
  assert.throws(function () { h.call('coachingDeliveryRun_'); }, /disk full/);
  assert.equal(conn.rolledBack, 1);
  assert.equal(conn.committed, 0);
  assert.equal(conn.closed, true, 'connection closed on the failure path too');
});

test('coaching delivery: runCoachingDelivery_ is FLAG-GATED and records OPS-8 outcome props', function () {
  let ran = 0;
  // Save/RESTORE the real binding: `delete h.ctx.coachingDeliveryRun_` used
  // to remove the ORIGINAL vm global (the stub had overwritten the same own
  // property), leaving every later test without the real function.
  const realDeliveryRun = h.ctx.coachingDeliveryRun_;
  h.ctx.coachingDeliveryRun_ = function () { ran++; return { result: 'ok 0 new, 0 continuing, 0 recovered-open (a..b) — no email (nothing new)' }; };
  h.state.props = {};   // flag unset → no-op, no outcome stamped
  h.call('runCoachingDelivery_');
  assert.equal(ran, 0);
  assert.equal(h.state.props.COACHING_DELIVERY_LAST_RESULT, undefined);

  h.state.props = { COACHING_DELIVERY_ENABLED: 'true' };
  h.call('runCoachingDelivery_');
  assert.equal(ran, 1);
  assert.ok(h.state.props.COACHING_DELIVERY_LAST, 'timestamp stamped');
  assert.match(h.state.props.COACHING_DELIVERY_LAST_RESULT, /^ok /);

  // A throw inside the run lands as ERROR: (the classifier's bad-word match).
  h.ctx.coachingDeliveryRun_ = function () { throw new Error('boom'); };
  h.call('runCoachingDelivery_');
  assert.match(h.state.props.COACHING_DELIVERY_LAST_RESULT, /^ERROR: boom/);
  h.ctx.coachingDeliveryRun_ = realDeliveryRun;
});

function installAdmin_() {
  h.state.userEmail = 'admin@x.com';
  h.state.props = { ADMIN_EMAILS: 'admin@x.com' };
  h.ctx.resolveUser_ = function () {
    return { email: h.state.userEmail, role: h.state.userEmail === 'admin@x.com' ? 'admin' : 'none' };
  };
}

test('coaching worklist: admin-gated; status filter maps to the WHERE clause; no conn → available:false', function () {
  installAdmin_();
  const conn = makeConn_('[]');
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  const out = JSON.parse(JSON.stringify(h.call('getCoachingWorklist', { status: 'closed' })));
  assert.equal(out.available, true);
  assert.equal(out.meta.status, 'closed');
  assert.ok(conn.sql.some(function (s) { return /status <> 'open'/.test(s); }),
    'closed = everything not open (resolved + dismissed)');
  // Unknown filter falls back to open; open filters on = 'open'.
  const conn2 = makeConn_('[]');
  h.ctx.getDashboardNeonConn_ = function () { return conn2; };
  assert.equal(h.call('getCoachingWorklist', { status: 'sneaky' }).meta.status, 'open');
  assert.ok(conn2.sql.some(function (s) { return /WHERE status = 'open'/.test(s); }));

  h.ctx.getDashboardNeonConn_ = function () { return null; };
  assert.equal(h.call('getCoachingWorklist', {}).available, false);

  h.state.userEmail = 'stranger@x.com';
  assert.throws(function () { h.call('getCoachingWorklist', {}); }, /admin/i);
});

test('coaching close: open-only UPDATE — a stale id / already-closed row is a clear error, never a silent overwrite', function () {
  installAdmin_();
  const conn = makeConn_('[]');
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  const before = h.state.locks;
  const out = h.call('updateCoachingFlagStatus', { id: 'id-9', action: 'Resolved', note: '  talked on Friday  ' });
  assert.equal(out.status, 'met', 'action is case-normalized; the pre-5b "resolved" is stored as met');
  assert.equal(h.state.locks, before + 1, 'LockService serialization (INV-01 data-mutation set)');
  const upd = conn.params.filter(function (x) { return /UPDATE coaching_flags/.test(x.sql); })[0];
  assert.match(upd.sql, /AND status = 'open'/);
  assert.equal(upd.p[1], 'met');
  assert.equal(upd.p[2], 'talked on Friday', 'note trimmed');
  assert.equal(upd.p[3], 'admin@x.com', 'closed_by audit');
  assert.equal(upd.p[4], 'id-9');

  // 0 rows updated → the race error.
  h.ctx.getDashboardNeonConn_ = function () { return makeConn_('[]', { updateResult: 0 }); };
  assert.throws(function () { h.call('updateCoachingFlagStatus', { id: 'id-9', action: 'resolved' }); },
    /not open any more/);

  // Validation: bad action, missing id, oversize note capped not rejected.
  assert.throws(function () { h.call('updateCoachingFlagStatus', { id: 'x', action: 'deleted' }); },
    /met.*rotated.*dismissed/i);
  assert.throws(function () { h.call('updateCoachingFlagStatus', { action: 'resolved' }); }, /Missing flag id/);
  // Step 5b: rotated is a close of its own.
  const connR = makeConn_('[]');
  h.ctx.getDashboardNeonConn_ = function () { return connR; };
  assert.equal(h.call('updateCoachingFlagStatus', { id: 'r1', action: 'rotated' }).status, 'rotated');
  const conn3 = makeConn_('[]');
  h.ctx.getDashboardNeonConn_ = function () { return conn3; };
  h.call('updateCoachingFlagStatus', { id: 'x', action: 'dismissed', note: new Array(700).join('n') });
  const upd3 = conn3.params.filter(function (x) { return /UPDATE coaching_flags/.test(x.sql); })[0];
  assert.equal(upd3.p[2].length, 500, 'note capped at COACHING_NOTE_MAX_');

  h.state.userEmail = 'stranger@x.com';
  assert.throws(function () { h.call('updateCoachingFlagStatus', { id: 'x', action: 'resolved' }); }, /admin/i);
});

test('coaching triggers: install sets the enabled flag, uninstall clears it (the flag-gated-engine pattern)', function () {
  installAdmin_();
  h.call('installCoachingDeliveryTrigger');
  assert.equal(h.state.props.COACHING_DELIVERY_ENABLED, 'true');
  h.call('uninstallCoachingDeliveryTrigger');
  assert.equal(h.state.props.COACHING_DELIVERY_ENABLED, undefined);
});

// P13 (broad-scan 2026-08-27, OPS-1): flags commit BEFORE the email, so a
// failed send used to orphan the batch — next run classed them 'continuing'
// ("not re-notified") and no path ever emailed them. Un-notified flags now
// park in COACHING_NOTIFY_PENDING and fold into the next send; the property
// clears only on a CONFIRMED send.
//

test('coaching delivery P13: a failed send keeps the committed flags PENDING and says so', function () {
  const conn = installDeliveryStubs_([flag_('CSR', 'Brand New')], '[]');
  const realMail = h.ctx.MailApp;
  h.ctx.MailApp = { sendEmail: function () { throw new Error('Service invoked too many times'); } };
  let out;
  try { out = h.call('coachingDeliveryRun_'); } finally { h.ctx.MailApp = realMail; }
  assert.match(out.result, /EMAIL NOT SENT \(send failed\); 1 flag\(s\) kept pending/);
  assert.match(out.result, /^NOTIFY-FAILED 1 new, /, 'ENG-7: an unsent notification never leads "ok" (Health reads the prefix)');
  assert.equal(conn.committed, 1, 'the data work still committed — only the notification is pending');
  const pending = JSON.parse(h.state.props.COACHING_NOTIFY_PENDING);
  assert.deepEqual(pending.flags.map(function (f) { return f.agent; }), ['Brand New']);
});

test('coaching delivery P13: the next run folds pending flags into its email and clears the marker', function () {
  installDeliveryStubs_([], '[]');   // nothing new this run
  h.state.props.COACHING_NOTIFY_PENDING = JSON.stringify({
    window: { from: '2026-07-07', to: '2026-07-20' },
    flags: [{ dept: 'CSR', agent: 'Brand New', ratePct: 10, teamRatePct: 40,
              teamRatioPct: 25, gapPts: 30, missed: 30, rung: 40, answered: 4 }],
  });
  const out = h.call('coachingDeliveryRun_');
  assert.match(out.result, /^ok .*emailed admins \(incl\. 1 retried from a previous failed send\)/);
  assert.equal(h.state.sentEmails.length, 1);
  assert.match(h.state.sentEmails[0].body, /Brand New/);
  assert.equal(h.state.props.COACHING_NOTIFY_PENDING, undefined, 'cleared on the confirmed send');
});

// SF-4 / SF-6 (broad-scan 2026-11-24, scans F6 / F35).
test('SF-4: the coaching schema step runs BEFORE the project-wide script lock is taken', function () {
  const conn = installDeliveryStubs_([flag_('CSR', 'Brand New')], '[]');
  const heldAtDdl = [];
  const realCreate = conn.createStatement;
  conn.createStatement = function () {
    const st = realCreate.apply(conn, arguments);
    const realExec = st.execute;
    st.execute = function (sql) { if (/CREATE TABLE|CREATE UNIQUE INDEX/.test(sql)) heldAtDdl.push(h.state.lockHeld); return realExec ? realExec.apply(st, arguments) : true; };
    return st;
  };
  h.state.lockHeld = false;
  h.call('coachingDeliveryRun_');
  assert.ok(heldAtDdl.length > 0, 'the schema step ran');
  assert.ok(heldAtDdl.every(function (x) { return x === false; }), 'never under the script lock');
  assert.equal(h.state.lockHeld, false, 'and the lock was released');
});

test('SF-4: runCoachingDelivery_ stamps its START, and an error still records an outcome time', function () {
  const realDeliveryRun = h.ctx.coachingDeliveryRun_;
  try {
    h.state.props = { COACHING_DELIVERY_ENABLED: 'true' };
    let startedDuringRun = null;
    h.ctx.coachingDeliveryRun_ = function () { startedDuringRun = h.state.props.COACHING_DELIVERY_STARTED; return { result: 'ok 0 new' }; };
    h.call('runCoachingDelivery_');
    assert.ok(startedDuringRun, 'START is stamped before the run, so a killed run reads INTERRUPTED');
    h.state.props = { COACHING_DELIVERY_ENABLED: 'true' };
    h.ctx.coachingDeliveryRun_ = function () { throw new Error('boom'); };
    h.call('runCoachingDelivery_');
    assert.match(h.state.props.COACHING_DELIVERY_LAST_RESULT, /^ERROR: boom/);
    assert.ok(h.state.props.COACHING_DELIVERY_LAST >= h.state.props.COACHING_DELIVERY_STARTED,
      'an error is an outcome, not an interruption');
  } finally { h.ctx.coachingDeliveryRun_ = realDeliveryRun; }
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'SystemHealth.gs'), 'utf8');
  assert.match(src, /'out-coaching',[^\n]*'COACHING_DELIVERY_STARTED'\]/, 'the Health row compares the START stamp');
});

test('SF-6: a carried batch is CLAIMED under the lock -- gone from the property before its email goes out', function () {
  installDeliveryStubs_([], '[]');
  h.state.props.COACHING_NOTIFY_PENDING = JSON.stringify({
    window: { from: '2026-07-07', to: '2026-07-20' },
    flags: [{ dept: 'CSR', agent: 'Carried', ratePct: 10, teamRatePct: 40, teamRatioPct: 25, gapPts: 30, missed: 30, rung: 40, answered: 4 }],
  });
  const realSend = h.ctx.sendAppEmail_;
  let pendingAtSend = 'unseen';
  h.ctx.sendAppEmail_ = function (o) { pendingAtSend = h.state.props.COACHING_NOTIFY_PENDING; return realSend(o); };
  try { h.call('coachingDeliveryRun_'); } finally { h.ctx.sendAppEmail_ = realSend; }
  assert.equal(pendingAtSend, undefined, 'a second run waiting on the lock finds nothing left to re-send');
  assert.equal(h.state.props.COACHING_NOTIFY_PENDING, undefined);
});

test('coaching delivery P13: no admin recipients parks the batch instead of claiming a send', function () {
  installDeliveryStubs_([flag_('CSR', 'Nobody Told')], '[]');
  h.state.props.ADMIN_EMAILS = '';
  h.ctx.getAdminEmails_ = function () { return []; };
  let out;
  try { out = h.call('coachingDeliveryRun_'); } finally { delete h.ctx.getAdminEmails_; }
  assert.match(out.result, /^NOTIFY-FAILED .*EMAIL NOT SENT \(no admin recipients\)/);
  assert.ok(h.state.props.COACHING_NOTIFY_PENDING, 'batch parked for retry');
});

// PCR-7 (broad-scan 2026-09-23, Batch 8): the delivery's read-diff-write runs
// under the script lock updateCoachingFlagStatus takes, and its "continuing"
// UPDATE only touches OPEN rows -- an admin's close can no longer be rewritten
// back into a refreshed open card, and two overlapping runs cannot both insert.
test('PCR-7: the continuing UPDATE is guarded on status = open', function () {
  const conn = installDeliveryStubs_(
    [flag_('CSR', 'Still Bad')],
    JSON.stringify([{ id: 'id-1', department: 'CSR', agent_name: 'Still Bad' }]));
  h.call('coachingDeliveryRun_');
  const updates = conn.params.filter(function (x) { return /UPDATE coaching_flags/.test(x.sql); });
  assert.equal(updates.length, 1);
  assert.match(updates[0].sql, /WHERE id = \? AND status = 'open'/);
});

test('PCR-7: a busy script lock skips the run LOUDLY, before any read or write', function () {
  const conn = installDeliveryStubs_([flag_('CSR', 'Brand New')], '[]');
  h.state.lockBusy = true;
  try {
    const out = h.call('coachingDeliveryRun_');
    assert.match(out.result, /^skipped \(another coaching write is in progress/);
    assert.equal(conn.params.length, 0, 'nothing read or written without the lock');
    assert.equal(conn.committed, 0);
    assert.equal(h.state.sentEmails.length, 0);
    assert.equal(conn.closed, true, 'the connection is still closed');
  } finally { h.state.lockBusy = false; }
});

// BU-4 (broad-scan 2026-10-01): a dept whose compute THREW produced no flags,
// so every open flag in it diffed as "recovered" and the run said `ok`.
test('BU-4: an errored dept\'s open flags are left untouched (not recovered), and the run is PARTIAL', function () {
  const conn = installDeliveryStubs_([flag_('CSR', 'Still Bad')],
    JSON.stringify([{ id: 'id-1', department: 'CSR', agent_name: 'Still Bad' },
                    { id: 'id-2', department: 'Sales', agent_name: 'Was Flagged' }]));
  h.ctx.computeCoachingPreview_ = function () {
    return { available: true, window: { from: '2026-07-07', to: '2026-07-20' }, deptsScanned: 3,
             flags: [flag_('CSR', 'Still Bad')], errors: [{ dept: 'Sales', error: 'Service Spreadsheets timed out' }], thresholds: {} };
  };
  const out = JSON.parse(JSON.stringify(h.call('coachingDeliveryRun_')));
  assert.match(out.result, /^PARTIAL 0 new, 1 continuing, 0 recovered-open/,
    'pre-BU-4: "ok 0 new, 1 continuing, 1 recovered-open" -- Sales\' agent read as recovered');
  assert.match(out.result, /1 dept\(s\) errored, their open flags left untouched: Sales \(first: Service Spreadsheets timed out\)/);
  assert.equal(out.recoveredCount, 0);
  const updates = conn.params.filter(function (x) { return /UPDATE coaching_flags/.test(x.sql); });
  assert.deepEqual(updates.map(function (u) { return u.p[10]; }), ['id-1'], 'the errored dept\'s row is not refreshed either');
  assert.match(out.result, /^PARTIAL\b/, 'a HEALTH_BAD_PREFIXES_ prefix (system-health.test.js pins PARTIAL bad), not green');
});

test('BU-4: every dept errored -> FAILED, nothing read, written or emailed', function () {
  let connOpened = false;
  installDeliveryStubs_([], '[]');
  h.ctx.getDashboardNeonConn_ = function () { connOpened = true; return null; };
  h.ctx.computeCoachingPreview_ = function () {
    return { available: true, window: { from: '2026-07-07', to: '2026-07-20' }, deptsScanned: 2, flags: [],
             errors: [{ dept: 'CSR', error: 'boom' }, { dept: 'Sales', error: 'boom' }], thresholds: {} };
  };
  const out = JSON.parse(JSON.stringify(h.call('coachingDeliveryRun_')));
  assert.match(out.result, /^FAILED \(every dept errored -- nothing written, no email\)/);
  assert.equal(connOpened, false);
  assert.equal(h.state.sentEmails.length, 0);
});

// F3 (broad-scan 2026-10-14): the close verb took the PROJECT-WIDE script
// lock before connecting to Neon and running the CREATE TABLE, so a cold start
// held it and every other admin write failed its tryLock (ESC-D2's rule).
test('F3: coaching close connects + checks the schema BEFORE taking the script lock', function () {
  installAdmin_();
  const seen = [];
  const conn = makeConn_('[]');
  const ddl = conn.createStatement;
  conn.createStatement = function () {
    const st = ddl();
    const ex = st.execute;
    st.execute = function (s) { seen.push(['ddl', h.state.locks]); return ex(s); };
    return st;
  };
  const before = h.state.locks;
  h.ctx.getDashboardNeonConn_ = function () { seen.push(['connect', h.state.locks]); return conn; };
  h.call('updateCoachingFlagStatus', { id: 'id-1', action: 'resolved' });
  assert.ok(seen.length >= 2, 'connected and ran the schema DDL');
  assert.ok(seen.every(function (x) { return x[1] === before; }), 'no lock held while connecting or running DDL');
  assert.equal(h.state.locks, before + 1, 'the lock is still taken for the UPDATE');

  // Neon down: refused WITHOUT ever taking the lock.
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  const b2 = h.state.locks;
  assert.throws(function () { h.call('updateCoachingFlagStatus', { id: 'id-1', action: 'resolved' }); }, /not configured\/reachable/);
  assert.equal(h.state.locks, b2);

  // Lock busy: no UPDATE, the connection is closed, the error is clear.
  const c3 = makeConn_('[]');
  h.ctx.getDashboardNeonConn_ = function () { return c3; };
  h.state.lockBusy = true;
  try {
    assert.throws(function () { h.call('updateCoachingFlagStatus', { id: 'id-1', action: 'resolved' }); }, /in progress/);
  } finally { h.state.lockBusy = false; }
  assert.equal(c3.params.filter(function (x) { return /UPDATE coaching_flags/.test(x.sql); }).length, 0);
  assert.equal(c3.closed, true);
});

// ── RUN-2 / RUN-6 (broad-scan 2026-11-09, Batch 5) ─────────────────────────

test('RUN-2: a held manager email that did not send makes the run NOTIFY-FAILED, not ok', function () {
  installDeliveryStubs_([flag_('CSR', 'Brand New')], '[]');
  const real = h.ctx.coachingSendHeldManagerEmails_;
  h.ctx.coachingSendHeldManagerEmails_ = function () { return { sent: 0, failed: 1 }; };
  let out;
  try { out = h.call('coachingDeliveryRun_'); } finally { h.ctx.coachingSendHeldManagerEmails_ = real; }
  assert.match(out.result, /^NOTIFY-FAILED 1 new, /, 'the admin summary went out, the held manager email did not');
  assert.match(out.result, /1 held manager email\(s\) not sent/);
  assert.match(out.result, /emailed admins/);
});

test('RUN-6: the pending payload is cut to what the email reads and to what FITS a property', function () {
  const longFlag = function (i) {
    return { dept: 'Customer Success Department', agent: 'Agent With A Long Name Number ' + i, ratePct: 21.4,
      teamRatePct: 77.7, teamRatioPct: 27.6, gapPts: 56.2, missed: 55, rung: 70, answered: 15,
      // fields a full flag record carries that the email never reads
      daily: new Array(10).fill({ date: '2026-07-07', rung: 7, answered: 2, missed: 5 }), notes: 'x'.repeat(120) };
  };
  const flags = [];
  for (let i = 0; i < 80; i++) flags.push(longFlag(i));
  const win = { from: '2026-07-07', to: '2026-07-20' };
  assert.ok(JSON.stringify({ window: win, flags: flags.slice(0, 40) }).length > 9000,
    'the old payload (40 full records) did not fit the ~9 KB limit');
  const p = h.call('coachingPendingPayload_', win, flags);
  assert.ok(p.json.length <= 8000, 'fits: ' + p.json.length);
  const back = JSON.parse(p.json);
  assert.equal(back.flags.length, p.kept);
  assert.ok(p.kept >= 40 && p.kept < 80, 'slim records: more than the old 40 fit, not all 80 (' + p.kept + ')');
  assert.deepEqual(Object.keys(back.flags[0]).sort(),
    ['agent', 'dept', 'gapPts', 'missed', 'ratePct', 'rung', 'teamRatePct', 'teamRatioPct']);
  assert.deepEqual(back.window, win);
  const flat = JSON.parse(h.call('coachingPendingPayload_', win, [Object.assign(flag_('CSR', 'A'), { flatRatePct: 60 })]).json);
  assert.equal(flat.flags[0].flatRatePct, 60, 'the flat-floor figure the email shows is kept');
  assert.equal(h.call('coachingPendingPayload_', win, []).kept, 0);
});

test('RUN-6: a failed send says how many flags were REALLY kept pending, and when none could be', function () {
  const many = [];
  for (let i = 0; i < 80; i++) many.push(flag_('Customer Success Department', 'Agent With A Long Name Number ' + i));
  installDeliveryStubs_(many, '[]');
  const realMail = h.ctx.MailApp;
  h.ctx.MailApp = { sendEmail: function () { throw new Error('Service invoked too many times'); } };
  let out;
  try { out = h.call('coachingDeliveryRun_'); } finally { h.ctx.MailApp = realMail; }
  const kept = JSON.parse(h.state.props.COACHING_NOTIFY_PENDING).flags.length;
  assert.ok(kept > 0 && kept < 80);
  assert.match(out.result, new RegExp(kept + ' flag\\(s\\) kept pending, re-emailed on the next run \\(' + (80 - kept)
    + ' more did not fit and are on the worklist only\\)'));

  // The save itself failing is said, not papered over.
  installDeliveryStubs_([flag_('CSR', 'Brand New')], '[]');
  h.ctx.MailApp = { sendEmail: function () { throw new Error('quota'); } };
  const realPayload = h.ctx.coachingPendingPayload_;
  h.ctx.coachingPendingPayload_ = function () { return { json: 'x'.repeat(20000), kept: 1 }; };   // over the property limit
  try { out = h.call('coachingDeliveryRun_'); }
  finally { h.ctx.MailApp = realMail; h.ctx.coachingPendingPayload_ = realPayload; }
  assert.match(out.result, /the 1 flag\(s\) could NOT be kept pending -- they are on the worklist only/);
  assert.equal(h.state.props.COACHING_NOTIFY_PENDING, undefined);
});
