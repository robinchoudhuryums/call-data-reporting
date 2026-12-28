'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// Batch G: the Outbound report — the first read surface over Neon's
// outbound_calls beyond Caller Lookup. Pins the two CONTRACT caveats
// (roster-dept attribution — never the raw CDR org label; "connected" as a
// disclosed stricter subset of "called back"), the abandon side's reuse of
// the Inbound report's dept predicate + work-window clause (the owner
// ruling: out-of-window calls are never a dept metric), and the callback
// linkage's hash join + window.

// Util.gs joins the load for the vetting probe (assertAdmin_ /
// logStatusReturn_); the pre-existing tests are unaffected by it.
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'InboundReport.gs', 'OutboundReport.gs'] });
// CBX-1 (owner 2026-11-02): the company view leaves CSR's callers out of its
// totals. These suites test the callback ENGINE on fixtures where CSR is a
// main department, so they run with no exclusion; CBX-1's own tests (in
// outbound-callback-dept.test.js) switch it back on.
h.ctx.OB_CB_COMPANY_EXCLUDED_DEPTS_ = [];

// Cross-file stubs (Data.gs / QCDReport.gs / DeptConfig.gs not loaded — each
// stub mirrors the real signature; the real implementations are pinned by
// their own suites).
function installStubs_() {
  h.ctx.isIsoDate_ = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); };
  h.ctx.getAllDepartments_ = function () { return ['CSR', 'Sales']; };
  h.ctx.queuesForDept_ = function (dept) { return dept === 'CSR' ? ['A_Q_CustomerSuccess'] : ['A_Q_Sales']; };
  h.ctx.getInboundQueueAliases_ = function (dept) { return dept === 'CSR' ? ['A_Q_CSR'] : []; };
  h.ctx.resolveUser_ = function () {
    return h.state.testUser || { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  };
}
installStubs_();

function makeConn_(json, opts) {
  opts = opts || {};
  const conn = {
    sql: [], closed: false,
    createStatement: function () {
      return {
        executeQuery: function (s) {
          conn.sql.push(s);
          if (opts.throwOnQuery) throw new Error('connection reset');
          let n = 0;
          return { next: function () { return n++ === 0; },
                   getString: function () { return json; },
                   close: function () {} };
        },
        close: function () {},
      };
    },
    close: function () { conn.closed = true; },
  };
  return conn;
}

const BLOB_ = {
  agents: [
    { agent: 'Ann',   ob_total: 40, ob_connected: 30, ob_talk_sec: 6000, attempts: 45 },
    { agent: 'Bob',   ob_total: 10, ob_connected: 5,  ob_talk_sec: 1000, attempts: 12 },
    { agent: 'Casey', ob_total: 8,  ob_connected: 4,  ob_talk_sec: 800,  attempts: 9 },
    { agent: 'Ghost', ob_total: 3,  ob_connected: 0,  ob_talk_sec: 0,    attempts: 3 },
  ],
  // CE-1: the callback EVENT rows (obCallbackEventsSql_'s shape). Four
  // trackable CSR-queue callers + one anonymous: Ann (CSR) calls back k1
  // (connected, 30 min) and k2 (rang out, 1 h); Bob (Sales) dials k3 (another
  // team); nobody dials k4.
  cbCounts: [
    { w: 'cur', kind: 'queue', anon: false, q: 'a_q_csr', n: 4 },
    { w: 'cur', kind: 'queue', anon: true, q: 'a_q_csr', n: 1 },
  ],
  cbAb: [
    [1, '2026-08-18', '08:00:00', 'a_q_csr', 'c1'],
    [2, '2026-08-18', '08:10:00', 'a_q_csr', 'c2'],
    [3, '2026-08-18', '08:20:00', 'a_q_csr', 'c3'],
    [4, '2026-08-01', '08:30:00', 'a_q_csr', 'c4'],
  ],
  cbOb: [
    [1, '2026-08-18', '08:30:00', 'o1', 'Ann', true],
    [2, '2026-08-18', '09:10:00', 'o2', 'Ann', false],
    [3, '2026-08-18', '09:20:00', 'o3', 'Bob', true],
  ],
  cbAns: [],
  coverageStart: '2026-08-15',
};

const ROSTER_ = { Ann: ['CSR'], Bob: ['Sales'], Casey: ['CSR', 'Sales'] };
const OB_SRC_EARLY_ = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script',
  'department-dashboard', 'OutboundReport.gs'), 'utf8');

function scope_(dept) {
  return { from: '2026-08-01', to: '2026-08-19', dept: dept || '',
           companyView: !dept, user: { role: 'admin' } };
}

// ── The resolver (gate) ─────────────────────────────────────────────────────

test('outbound resolver: admin-only while vetted; validation; ALL → company view', function () {
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  const s = h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19', department: 'ALL' });
  assert.equal(s.dept, '');
  assert.equal(s.companyView, true);
  assert.equal(h.call('outboundResolveRequest_',
    { from: '2026-08-01', to: '2026-08-19', department: 'CSR' }).dept, 'CSR');

  assert.throws(function () {
    h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19', department: 'Nope' });
  }, /Unknown department/);
  assert.throws(function () {
    h.call('outboundResolveRequest_', { from: 'yesterday', to: '2026-08-19' });
  }, /YYYY-MM-DD/);
  assert.throws(function () {
    h.call('outboundResolveRequest_', { from: '2026-08-19', to: '2026-08-01' });
  }, /on or before/);
  assert.throws(function () {
    h.call('outboundResolveRequest_', { from: '2020-01-01', to: '2026-08-19' });
  }, /capped/);

  const gateWas = h.ctx.OUTBOUND_VETTING_GATE_;
  h.ctx.OUTBOUND_VETTING_GATE_ = true;   // the HELD state (released 2026-12-02; the gated path stays pinned)
  try {
    // The vetting gate: manager (and none) refused — the latent per-dept path
    // below it is release-day behavior, mirrored from directCallResolveRequest_.
    h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
    assert.throws(function () {
      h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19' });
    }, /admin-only while it is being vetted/);
    h.state.testUser = { email: 'n@x.com', role: 'none' };
    assert.throws(function () {
      h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19' });
    }, /Not authorized/);
  } finally { h.ctx.OUTBOUND_VETTING_GATE_ = gateWas; }
  h.state.testUser = null;
});

// 6c: the RELEASE path. The vetting gate above is the only thing standing
// between this report and its managers, and until now nothing proved that
// removing it actually WORKS -- the per-dept branch beneath it has been
// unreachable dead code since the day it was written. Releasing on an
// unexercised branch is how a runbook's last step turns into an incident.
//
// These flip the real switch (hence `var`, not `const`, in OutboundReport.gs)
// and assert the latent per-dept semantics, so the operator's step 4 is a
// flag flip over tested behavior rather than a leap.
test('6c: with the vetting gate released, a single-dept manager is PINNED to their dept', function () {
  const orig = h.ctx.OUTBOUND_VETTING_GATE_;
  h.ctx.OUTBOUND_VETTING_GATE_ = false;
  try {
    h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
    // No dept passed -> their own, never a company view.
    const s = h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19' });
    assert.equal(s.dept, 'CSR');
    assert.equal(s.companyView, false, 'a single-dept manager must never get the company view');
    // ALL is not an escape hatch for them.
    assert.equal(h.call('outboundResolveRequest_',
      { from: '2026-08-01', to: '2026-08-19', department: 'ALL' }).dept, 'CSR');
    // Another dept is refused -- the release widens WHO may read, never WHAT.
    assert.throws(function () {
      h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19', department: 'Sales' });
    }, /Not authorized for this department/);
    // role 'none' stays out regardless of the gate.
    h.state.testUser = { email: 'n@x.com', role: 'none' };
    assert.throws(function () {
      h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19' });
    }, /Not authorized/);
    // A-1: the AGENT role (fail-closed shape: department null, departments
    // []) is neither 'none' nor 'manager'. A role-none DENYLIST let it fall
    // through to the admin-style branch -- company view, any dept -- the
    // day the gate flips. The allowlist refuses it before the dept branch.
    h.state.testUser = { email: 'a@x.com', role: 'agent', department: null, departments: [],
                         agentDept: 'CSR', agentName: 'Agent One' };
    assert.throws(function () {
      h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19' });
    }, /Not authorized/);
    assert.throws(function () {
      h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19', department: 'ALL' });
    }, /Not authorized/);
    // Same allowlist on the Inbound resolver (loaded in this suite), with its
    // own vetting gate still standing: the agent must be refused by the
    // allowlist, never by the "admin-only while vetted" message.
    assert.throws(function () {
      h.call('inboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19', department: 'ALL' });
    }, /^Error: Not authorized\.$/);
  } finally {
    h.ctx.OUTBOUND_VETTING_GATE_ = orig;
    h.state.testUser = null;
  }
});

test('6c: released, a MULTI-dept manager may pick any assigned dept and no other', function () {
  const orig = h.ctx.OUTBOUND_VETTING_GATE_;
  h.ctx.OUTBOUND_VETTING_GATE_ = false;
  try {
    h.state.testUser = { email: 'm2@x.com', role: 'manager', department: 'CSR', departments: ['CSR', 'Sales'] };
    assert.equal(h.call('outboundResolveRequest_',
      { from: '2026-08-01', to: '2026-08-19', department: 'Sales' }).dept, 'Sales');
    // Blank falls back to their FIRST dept, not a company view (Tier C).
    const blank = h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19' });
    assert.equal(blank.dept, 'CSR');
    assert.equal(blank.companyView, false);
    // An allDepts manager takes the admin-style branch: ALL means company.
    h.state.testUser = { email: 'all@x.com', role: 'manager', allDepts: true, departments: ['CSR', 'Sales'] };
    const all = h.call('outboundResolveRequest_',
      { from: '2026-08-01', to: '2026-08-19', department: 'ALL' });
    assert.equal(all.companyView, true);
  } finally {
    h.ctx.OUTBOUND_VETTING_GATE_ = orig;
    h.state.testUser = null;
  }
});

test('6c: the gate is the ONLY thing the release flips — admins are unaffected either way', function () {
  const orig = h.ctx.OUTBOUND_VETTING_GATE_;
  try {
    h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
    h.ctx.OUTBOUND_VETTING_GATE_ = true;
    const gated = h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19', department: 'CSR' });
    h.ctx.OUTBOUND_VETTING_GATE_ = false;
    const open = h.call('outboundResolveRequest_', { from: '2026-08-01', to: '2026-08-19', department: 'CSR' });
    assert.deepEqual(open, gated,
      'flipping the release switch must not change one byte of what an ADMIN '
      + 'resolves to -- if it does, the switch is doing more than releasing.');
  } finally {
    h.ctx.OUTBOUND_VETTING_GATE_ = orig;
    h.state.testUser = null;
  }
});

// ── The SQL (pinned properties, not literal bytes) ──────────────────────────

function runCompute_(dept, blob) {
  const conn = makeConn_(JSON.stringify(blob || BLOB_));
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  h.ctx.buildDeptsByAgent_ = function () { return ROSTER_; };
  const out = JSON.parse(JSON.stringify(h.call('computeOutboundReport_', scope_(dept))));
  return { out: out, sql: conn.sql.join('\n'), conn: conn };
}

test('outbound SQL: the abandon side reuses the Inbound dept predicate AND the work-window clause', function () {
  const r = runCompute_('CSR');
  // Work-window scope (owner ruling), the inbound-window-scope pattern: the
  // ONE abandon scan (CE-1's cb_ab CTE) must carry the clause -- a second
  // `FROM inbound_calls c` without it would silently widen the population.
  const froms = r.sql.split('FROM inbound_calls c').length - 1;
  const windowed = r.sql.split(
    "c.call_start IS NULL OR (c.call_start >= (CASE WHEN").length - 1;
  assert.equal(froms, 1, 'CE-1: one abandon scan feeds every callback figure');
  assert.equal(windowed, froms,
    'every dept-facing FROM inbound_calls c must be window-scoped — found ' + windowed + '/' + froms);
  // Dept attribution via the shared predicate: RAW alias (a_q_csr) included,
  // lower-cased — so abandonedTotal is EXACTLY the Inbound report's Abandoned
  // population for the same scope.
  assert.match(r.sql, /'a_q_csr'/);
  assert.match(r.sql, /disposition = 'abandoned'/);
});

test('outbound SQL: callback linkage joins by caller hash, through to + the callback window', function () {
  const r = runCompute_('CSR');
  assert.match(r.sql, /JOIN cb_k k ON k\.h = o\.callee_hash/, 'the hash spaces are shared (CLAUDE.md)');
  // B1/PC-1: from - window (the leading edge) through to + trailing window +
  // callback window (a trailing attempt's own window).
  assert.match(r.sql, /o\.call_date BETWEEN '2026-07-29'::date AND '2026-08-25'::date/,
    'to + OUTBOUND_CALLBACK_WINDOW_DAYS: a last-day abandon can be called back after the window');
  assert.match(r.sql, /c\.call_date BETWEEN '2026-07-29'::date AND '2026-08-22'::date/,
    'B1/PC-1: attempts read one window either side of [from, to]');
  assert.match(r.sql, /THEN 'post' .*THEN 'lb'/, 'the edge rows get labels no count reads');
  assert.match(r.sql, /dense_rank\(\) OVER \(ORDER BY x\.h\)/,
    'callers leave the database as per-request integer keys, never as hashes');
});

test('outbound SQL: agents group by agent_name ONLY — the raw CDR org label is never read', function () {
  const r = runCompute_('CSR');
  // BF-2: grouped by the TRIMMED name, a missing one '' -- the sheet twin's key.
  assert.match(r.sql, /SELECT COALESCE\(trim\(agent_name\), ''\) AS agent, count\(\*\) AS ob_total/);
  assert.match(r.sql, /GROUP BY 1\) t\)/);
  assert.doesNotMatch(r.sql, /GROUP BY agent_name\) t\)/);
  assert.ok(!/o\.department/.test(r.sql) && !/agent_dept/.test(r.sql),
    'the contract caveat: attribution is roster-side, the org-label column stays unread');
});

test('outbound SQL: company view drops the dept predicate but keeps the window clause', function () {
  const r = runCompute_('');
  assert.ok(!/entry_queue,''\)\)\) IN \(/.test(r.sql), 'no dept scoping in the company view');
  assert.ok(r.out.callbackByDept, 'CB-1: the company view carries the per-dept table');
  assert.match(r.sql, /c\.call_start IS NULL OR \(c\.call_start >= \(CASE WHEN/,
    'the work-window ruling applies to the company figure too');
});

// ── Roster attribution + shaping (pure) ─────────────────────────────────────

test('outbound shaping: dept view keeps ONLY that roster\'s agents; off-roster dialers disclosed, not silently dropped', function () {
  const r = runCompute_('CSR');
  assert.deepEqual(r.out.agents.map(function (a) { return a.agent; }), ['Ann', 'Casey'],
    'Bob (Sales roster) and Ghost (no roster) are out; crossover Casey is in');
  assert.equal(r.out.meta.offRosterAgents, 2);
  // KPIs reconcile against the rows shown.
  assert.equal(r.out.kpis.obTotal, 48);
  assert.equal(r.out.kpis.obConnected, 34);
  assert.equal(r.out.kpis.agents, 2);
  assert.equal(r.out.kpis.obConnectRate, 70.8, '34/48 rounded to 0.1');
  assert.equal(r.out.kpis.obAttSec, Math.round(6800 / 34));
});

test('outbound shaping: company view shows everyone — crossover labeled with all homes, no roster = "Unrostered"', function () {
  const r = runCompute_('');
  const byName = {};
  r.out.agents.forEach(function (a) { byName[a.agent] = a; });
  assert.equal(r.out.agents.length, 4);
  assert.equal(byName.Casey.dept, 'CSR, Sales');
  assert.equal(byName.Ghost.dept, 'Unrostered');
  assert.equal(r.out.meta.unrosteredAgents, 1);
  assert.equal(r.out.meta.offRosterAgents, 0);
  assert.equal(byName.Ghost.obConnectRate, 0, '0/3 is a real 0%, not null');
  assert.equal(byName.Ghost.obAttSec, 0, 'no connected calls → no ATT, never NaN');
});

test('outbound shaping: the callback figures are EPISODES -- anonymous callers are never "not called back"', function () {
  const cb = runCompute_('CSR').out.callback;
  assert.equal(cb.abandonedTotal, 5, 'raw: the Inbound report parity');
  assert.equal(cb.abandonedAnonymous, 1);
  assert.equal(cb.abandonedTracked, 4);
  assert.equal(cb.episodes, 4);
  assert.equal(cb.own, 2, 'Ann (CSR) dialed k1 and k2');
  assert.equal(cb.ownPct, 50, '2/4 episodes, NOT 2/5 abandons');
  assert.equal(cb.ownConnected, 1, 'the disclosed stricter subset');
  assert.equal(cb.other, 1, 'Bob is on the Sales roster: another team');
  assert.equal(cb.none, 1);
  assert.equal(cb.medianCallbackSec, 2700, 'median of 30 min and 1 h, own team only');
});

test('outbound shaping: zero episodes → null rates (never NaN/Infinity)', function () {
  const blob = JSON.parse(JSON.stringify(BLOB_));
  blob.cbCounts = [{ w: 'cur', kind: 'queue', anon: true, q: 'a_q_csr', n: 3 }];
  blob.cbAb = []; blob.cbOb = [];
  const cb = runCompute_('CSR', blob).out.callback;
  assert.equal(cb.abandonedTotal, 3);
  assert.equal(cb.episodes, 0);
  assert.equal(cb.ownPct, null);
  assert.equal(cb.medianCallbackSec, null);
});

// ── Failure modes ───────────────────────────────────────────────────────────

// ── v2 follow-ons ───────────────────────────────────────────────────────────

test('outbound v2: the abandon denominator EXCLUDES is_internal rows (the inbound metric-query rule v1 missed)', function () {
  const r = runCompute_('CSR');
  assert.match(r.sql, /COALESCE\(c\.is_internal, FALSE\) = FALSE/);
});

test('outbound v2: pending comes from the engine against the SCRIPT-TZ today, never Neon\'s current_date', function () {
  const r = runCompute_('CSR');
  assert.doesNotMatch(r.sql, /current_date/);
  assert.match(OB_SRC_EARLY_, /todayIso: obTodayIso_\(\),/, 'the engine context carries the script-TZ today');
});

test('outbound v2: the daily series counts episodes by their FIRST attempt (chart can never disagree with the KPI)', function () {
  const shaped = runCompute_('CSR').out;
  assert.deepEqual(shaped.daily, [
    { date: '2026-08-01', episodes: 1, own: 0, other: 0, ratePct: 0 },
    { date: '2026-08-18', episodes: 3, own: 2, other: 1, ratePct: 66.7 },
  ]);
  const sum = shaped.daily.reduce(function (a, d) { return a + d.episodes; }, 0);
  assert.equal(sum, shaped.callback.episodes);
});

test('outbound v2: prior-window blocks appear when computePriorWindow_ exists, and route through the SAME roster filter', function () {
  h.ctx.computePriorWindow_ = function () { return { from: '2026-07-14', to: '2026-07-31' }; };
  try {
    const blob = Object.assign({}, BLOB_, {
      agentsPrior: [
        { agent: 'Ann',   ob_total: 20, ob_connected: 10, ob_talk_sec: 2000, attempts: 22 },
        { agent: 'Bob',   ob_total: 99, ob_connected: 99, ob_talk_sec: 9999, attempts: 99 },
        { agent: 'Ghost', ob_total: 50, ob_connected: 50, ob_talk_sec: 5000, attempts: 50 },
      ],
      cbCounts: BLOB_.cbCounts.concat([{ w: 'pri', kind: 'queue', anon: false, q: 'a_q_csr', n: 2 }]),
      cbAb: BLOB_.cbAb.concat([[8, '2026-07-20', '08:00:00', 'a_q_csr', 'p1'],
                               [9, '2026-07-21', '08:00:00', 'a_q_csr', 'p2']]),
      cbOb: BLOB_.cbOb.concat([[8, '2026-07-20', '09:00:00', 'po1', 'Ann', true]]),
    });
    const r = runCompute_('CSR', blob);
    assert.match(r.sql, /'agentsPrior'/);
    assert.match(r.sql, /WHEN c\.call_date <= '2026-07-31'::date THEN 'pri'/);
    assert.match(r.sql, /c\.call_date BETWEEN '2026-07-11'::date AND '2026-08-22'::date/,
      'one abandon scan spans the prior window through the current one (B1/PC-1: + one window either side)');
    assert.match(r.sql, /WHEN c\.call_date < '2026-07-14'::date THEN 'lb'/);
    // Prior KPIs exclude Bob (Sales roster) and Ghost (unrostered) exactly
    // like the current window — the delta chips compare like with like.
    assert.equal(r.out.kpisPrior.obTotal, 20);
    assert.equal(r.out.kpisPrior.agents, 1);
    assert.equal(r.out.callbackPrior.episodes, 2, 'prior episodes start in the prior window only');
    assert.equal(r.out.callbackPrior.ownPct, 50);
    assert.equal(r.out.callback.episodes, 4, 'the current window is untouched by the prior rows');
  } finally {
    delete h.ctx.computePriorWindow_;
  }
});

test('outbound v2: without computePriorWindow_ (or prior data) the prior blocks are null — no chip, no crash', function () {
  const r = runCompute_('CSR');
  assert.ok(!/agentsPrior/.test(r.sql));
  assert.equal(r.out.kpisPrior, null);
  assert.equal(r.out.callbackPrior, null);
});

function uncalledRow_(id, date) {
  return { call_date: date || '2026-08-19', call_id: id, cst_start: '10:41:00',
           entry_queue: 'A_Q_CSR', final_queue: 'A_Q_CSR', abandon_stage: 'queue',
           abandoned_on_hold: false, wait_seconds: 95, hold_seconds: null };
}

function makeSeqConn_(jsons) {
  const conn = {
    sql: [], closed: false,
    createStatement: function () {
      return {
        executeQuery: function (s) {
          const json = jsons[conn.sql.length];
          conn.sql.push(s);
          let n = 0;
          return { next: function () { return n++ === 0; },
                   getString: function () { return json; },
                   close: function () {} };
        },
        close: function () {},
      };
    },
    close: function () { conn.closed = true; },
  };
  return conn;
}

test('CE-2: getOutboundUncalled groups the none / pending episodes, with status, late tags and the dialed line -- no caller identity', function () {
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  h.ctx.buildDeptsByAgent_ = function () { return ROSTER_; };
  h.ctx.inboundDialInLabels_ = function () { return { '18005550100': 'Main CSR Line' }; };
  const realToday = h.ctx.obTodayIso_;
  h.ctx.obTodayIso_ = function () { return '2026-08-20'; };
  try {
    const events = JSON.stringify({ cbCounts: BLOB_.cbCounts,
      cbAb: BLOB_.cbAb.concat([
        [4, '2026-08-02', '09:00:00', 'a_q_csr', 'c4b'],    // k4 tries again: same episode
        [5, '2026-08-19', '08:00:00', 'a_q_csr', 'c5']]),   // k5: still inside the window
      cbOb: BLOB_.cbOb.concat([[4, '2026-08-09', '10:00:00', 'late', 'Ann', true]]),   // k4 called back late
      cbAns: [] });
    const detail = JSON.stringify([
      Object.assign(uncalledRow_('c5', '2026-08-19'), { dial_in_number: '+1 (800) 555-0100' }),
      uncalledRow_('c4b', '2026-08-02'), uncalledRow_('c4', '2026-08-01')]);
    const conn = makeSeqConn_([events, detail]);
    h.ctx.getDashboardNeonConn_ = function () { return conn; };
    const out = JSON.parse(JSON.stringify(h.call('getOutboundUncalled',
      { from: '2026-08-01', to: '2026-08-19', department: 'CSR' })));
    assert.equal(conn.sql.length, 2, 'the event fetch, then the detail for exactly those attempts');
    assert.match(conn.sql[0], /^WITH cb_ab AS \(/, 'the SAME event fetch as the report');
    assert.match(conn.sql[0], /COALESCE\(c\.is_internal, FALSE\) = FALSE/);
    assert.match(conn.sql[0], /c\.call_start IS NULL OR \(c\.call_start >= \(CASE WHEN/, 'work-window scoped like the report');
    assert.match(conn.sql[0], /'a_q_csr'/, 'dept predicate applied');
    assert.match(conn.sql[0], /o\.call_date BETWEEN '2026-07-29'::date AND '2026-09-08'::date/,
      'dials read to + window + OUTBOUND_LATE_HORIZON_DAYS, for the late tags (B1/PC-1: + the edges)');
    assert.match(conn.sql[1], /c\.dial_in_number/);
    assert.match(conn.sql[1], /\(c\.call_date, c\.call_id\) IN \(\('2026-08-19'::date, 'c5'\), \('2026-08-01'::date, 'c4'\), \('2026-08-02'::date, 'c4b'\)\)/,
      'k1/k2 were called back by the team and k3 contacted by another team: never listed');
    assert.ok(!/caller_hash|"k"/.test(JSON.stringify(out)), 'no hash and no caller key in the response');
    assert.deepEqual([out.meta.episodes, out.meta.pending, out.meta.missed], [2, 1, 1]);
    assert.equal(out.episodes.length, 2, 'newest episode first');
    const p = out.episodes[0], m = out.episodes[1];
    assert.deepEqual([p.status, p.daysLeft, p.firstIso], ['pending', 2, '2026-08-19'], '08-19 + 3 = 08-22: two days left');
    assert.deepEqual(p.late, { calledBack: null, gotThrough: null });
    assert.equal(m.status, 'missed');
    assert.deepEqual(m.attempts, [{ callDate: '2026-08-01', callId: 'c4' }, { callDate: '2026-08-02', callId: 'c4b' }],
      'attempts oldest first');
    assert.deepEqual(m.late.calledBack, { iso: '2026-08-09', hms: '10:00:00', daysAfter: 7, team: 'own', agent: 'Ann' },
      'a dial after the 08-05 deadline is a TAG, never an outcome');
    assert.equal(out.calls[0].callId, 'c5', 'flat rows newest first');
    assert.equal(out.calls[0].dialIn, 'Main CSR Line', 'the dialed line, labelled from DIAL_IN_LABELS');
    assert.equal(out.calls[1].dialIn, null);
    assert.equal(out.meta.truncated, false);
    assert.equal(conn.closed, true);
  } finally {
    h.ctx.obTodayIso_ = realToday;
    delete h.ctx.inboundDialInLabels_;
  }

  // Truncation: whole episodes newest first up to the 200-attempt cap.
  const many = [];
  for (let i = 0; i < 201; i++) many.push([100 + i, '2026-08-05', '08:00:00', 'a_q_csr', 'id' + i]);
  const conn2 = makeSeqConn_([JSON.stringify({ cbCounts: [], cbAb: many, cbOb: [], cbAns: [] }), '[]']);
  h.ctx.getDashboardNeonConn_ = function () { return conn2; };
  const big = JSON.parse(JSON.stringify(h.call('getOutboundUncalled',
    { from: '2026-08-01', to: '2026-08-19', department: 'CSR' })));
  assert.equal(big.meta.truncated, true);
  assert.equal(big.episodes.length, 200);
  assert.equal((conn2.sql[1].match(/::date, 'id/g) || []).length, 200);

  // Gate: rides the same resolver (manager refused while vetted).
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  const gateWas = h.ctx.OUTBOUND_VETTING_GATE_;
  h.ctx.OUTBOUND_VETTING_GATE_ = true;   // the HELD state (released 2026-12-02; the gated path stays pinned)
  try {
    assert.throws(function () {
      h.call('getOutboundUncalled', { from: '2026-08-01', to: '2026-08-19' });
    }, /admin-only while it is being vetted/);
  } finally { h.ctx.OUTBOUND_VETTING_GATE_ = gateWas; }
  h.state.testUser = null;

  // No conn → clean unavailable.
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  assert.equal(h.call('getOutboundUncalled',
    { from: '2026-08-01', to: '2026-08-19', department: 'CSR' }).meta.available, false);
});

test('CE-2: getOutboundCalledBack lists the episodes a dial decided -- dialer, team, own or other, delay, the callback id', function () {
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  h.ctx.buildDeptsByAgent_ = function () { return ROSTER_; };
  const events = JSON.stringify({ cbCounts: BLOB_.cbCounts, cbAb: BLOB_.cbAb, cbOb: BLOB_.cbOb, cbAns: [] });
  const detail = JSON.stringify([uncalledRow_('c1', '2026-08-18'), uncalledRow_('c2', '2026-08-18'),
    uncalledRow_('c3', '2026-08-18')]);
  const conn = makeSeqConn_([events, detail]);
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  const out = JSON.parse(JSON.stringify(h.call('getOutboundCalledBack',
    { from: '2026-08-01', to: '2026-08-19', department: 'CSR' })));
  assert.equal(conn.sql.length, 2);
  assert.match(conn.sql[0], /o\.call_date BETWEEN '2026-07-29'::date AND '2026-08-25'::date/,
    'no late horizon: the list shows what the tiles count');
  assert.match(conn.sql[1], /\(c\.call_date, c\.call_id\) IN \(/);
  assert.ok(!/caller_hash|"k"/.test(JSON.stringify(out)), 'no hash and no caller key');
  assert.deepEqual([out.meta.own, out.meta.other], [2, 1], 'the same split as the tiles');
  assert.equal(out.episodes.length, 3, 'k4 (nobody called) is not on this list');
  const by = {}; out.episodes.forEach(function (e) { by[e.first.callId] = e; });
  assert.deepEqual([by.c1.outcome, by.c1.agent, by.c1.team, by.c1.delaySec, by.c1.connected],
    ['own', 'Ann', 'CSR', 1800, true]);
  assert.deepEqual(by.c1.dial, { callDate: '2026-08-18', callStart: '08:30:00', callId: 'o1' },
    'the OUTBOUND call id behind the "↳ callback path"');
  assert.deepEqual([by.c3.outcome, by.c3.agent, by.c3.team], ['other', 'Bob', 'Sales']);
  assert.equal(by.c1.first.cstStart, '10:41:00', 'the first attempt’s detail row');
  assert.equal(by.c1.attempts, 1);

  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  const gateWas = h.ctx.OUTBOUND_VETTING_GATE_;
  h.ctx.OUTBOUND_VETTING_GATE_ = true;   // the HELD state (released 2026-12-02; the gated path stays pinned)
  try {
    assert.throws(function () {
      h.call('getOutboundCalledBack', { from: '2026-08-01', to: '2026-08-19' });
    }, /admin-only while it is being vetted/, 'the same 6c gate as the report');
  } finally { h.ctx.OUTBOUND_VETTING_GATE_ = gateWas; }
  h.state.testUser = null;
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  assert.equal(h.call('getOutboundCalledBack',
    { from: '2026-08-01', to: '2026-08-19', department: 'CSR' }).meta.available, false);
});

// ── The vetting instrument (runOutboundVettingCheck) ────────────────────────

// The vetting tests stub the two compute globals; capture the REAL vm
// functions here so the last vetting test can restore them (assignment
// over a vm global loses the original -- delete would remove it entirely).
const REAL_COMPUTE_OUTBOUND_ = h.ctx.computeOutboundReport_;
const REAL_COMPUTE_INBOUND_ = h.ctx.computeInboundReport_;
function restoreVetStubs_() {
  h.ctx.computeOutboundReport_ = REAL_COMPUTE_OUTBOUND_;
  h.ctx.computeInboundReport_ = REAL_COMPUTE_INBOUND_;
}

function makeVetConn_(pairsJson, opts) {
  opts = opts || {};
  const conn = {
    sql: [], prepared: [], closed: false,
    createStatement: function () {
      return {
        executeQuery: function (s) {
          conn.sql.push(s);
          let n = 0;
          return { next: function () { return n++ === 0; },
                   getString: function () { return pairsJson; }, close: function () {} };
        },
        close: function () {},
      };
    },
    prepareStatement: function (s) {
      const ps = { _p: {}, setString: function (i, v) { ps._p[i] = v; } };
      ps.executeQuery = function () {
        conn.prepared.push({ sql: s, p: ps._p });
        // Called-back verification (binds the outbound id) expects 1;
        // not-called-back verification expects 0 -- opts flip them to
        // simulate a wrong verdict.
        const isPair = /o\.call_id = \?/.test(s);
        const n = isPair ? (opts.pairVerifyCount !== undefined ? opts.pairVerifyCount : 1)
                         : (opts.uncalledVerifyCount !== undefined ? opts.uncalledVerifyCount : 0);
        let done = 0;
        return { next: function () { return done++ === 0; },
                 getString: function () { return String(n); }, close: function () {} };
      };
      ps.close = function () {};
      return ps;
    },
    close: function () { conn.closed = true; },
  };
  return conn;
}

const VET_PAIRS_ = JSON.stringify([
  { a_id: 'ab1', a_date: '2026-08-19', a_start: '10:00:00',
    o_id: 'ob1', o_date: '2026-08-19', o_start: '11:00:00' },
  { a_id: 'ab2', a_date: '2026-08-18', a_start: '09:00:00',
    o_id: null, o_date: null, o_start: null },
]);

function installVetStubs_(obAbandoned, ibAbandoned, conn) {
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  h.state.props = { OUTBOUND_VETTING_FROM: '2026-08-06', OUTBOUND_VETTING_TO: '2026-08-19' };
  h.ctx.computeOutboundReport_ = function () {
    return { meta: { available: true }, callback: { abandonedTotal: obAbandoned } };
  };
  h.ctx.computeInboundReport_ = function () {
    return { meta: { available: true }, kpis: { abandoned: ibAbandoned } };
  };
  h.ctx.getDashboardNeonConn_ = function () { return conn || makeVetConn_(VET_PAIRS_); };
}

test('vetting: clean run — parity across both code paths + both sample verdicts re-verified → ok', function () {
  const conn = makeVetConn_(VET_PAIRS_);
  installVetStubs_(25, 25, conn);
  const out = JSON.parse(JSON.stringify(h.call('runOutboundVettingCheck')));
  assert.match(out.result, /^ok parity 25 abandons/);
  assert.match(out.result, /1 called-back \+ 1 not-called-back/);
  assert.equal(conn.closed, true);
  // The pairs sweep carries the report's own denominator predicates.
  const pairs = conn.sql.join('\n');
  assert.match(pairs, /COALESCE\(c\.is_internal, FALSE\) = FALSE/);
  assert.match(pairs, /c\.call_start IS NULL OR \(c\.call_start >= \(CASE WHEN/);
  assert.match(pairs, /c\.caller_hash IS NOT NULL/);
  assert.match(pairs, /o\.callee_hash = c\.caller_hash/);
  assert.match(pairs, /LIMIT 200\)/);
  // Per-sample re-verification: bound params, never inlined ids; explicit
  // hash-equality + timestamp-ordering in a separately-written query.
  assert.equal(conn.prepared.length, 2);
  const pairV = conn.prepared.filter(function (q) { return /o\.call_id = \?/.test(q.sql); })[0];
  assert.ok(pairV, 'called-back verification ran');
  assert.equal(pairV.p[1], 'ab1');
  assert.equal(pairV.p[3], 'ob1');
  assert.match(pairV.sql, /o\.callee_hash = c\.caller_hash/);
  assert.match(pairV.sql, />= \(c\.call_date::timestamp/);
  const uncV = conn.prepared.filter(function (q) { return /SELECT caller_hash FROM inbound_calls/.test(q.sql); })[0];
  assert.ok(uncV, 'not-called-back verification ran');
  assert.equal(uncV.p[1], 'ab2');
});

test('PCR-9: a sheet-served outbound leg FAILS the vetting run -- it certifies nothing about the live report', function () {
  installVetStubs_(25, 25);
  h.ctx.computeOutboundReport_ = function () {
    return { meta: { available: true, fallbackSource: 'sheet' }, callback: { abandonedTotal: 25 } };
  };
  const res = h.call('runOutboundVettingCheck').result;
  assert.match(res, /^FAILED \(outbound served from the sheet copy/);
  assert.equal(h.state.props.OUTBOUND_VETTING_FROM, '2026-08-06', 'a FAILED run keeps the window for the re-run');
});

test('vetting: the two reports disagreeing is a MISMATCH, never ok', function () {
  installVetStubs_(25, 24);
  assert.match(h.call('runOutboundVettingCheck').result, /^MISMATCH parity: outbound=25 vs inbound=24/);
});

test('vetting: PASS self-clears OUTBOUND_VETTING_* params; MISMATCH/INCONCLUSIVE keep them for the re-run', function () {
  // Prop-registry batch: the tool params otherwise accumulate in the store
  // forever. Only the PASS verdict clears them — the OPS-8 gate contract's
  // fix-and-re-run loop needs the SAME window on a non-clean outcome.
  installVetStubs_(25, 24);
  h.call('runOutboundVettingCheck');   // MISMATCH
  assert.equal(h.state.props.OUTBOUND_VETTING_FROM, '2026-08-06', 'MISMATCH keeps the window');
  installVetStubs_(0, 0);
  h.call('runOutboundVettingCheck');   // INCONCLUSIVE
  assert.equal(h.state.props.OUTBOUND_VETTING_TO, '2026-08-19', 'INCONCLUSIVE keeps the window');
  installVetStubs_(25, 25, makeVetConn_(VET_PAIRS_));
  h.call('runOutboundVettingCheck');   // ok
  assert.ok(!('OUTBOUND_VETTING_FROM' in h.state.props), 'PASS clears FROM');
  assert.ok(!('OUTBOUND_VETTING_TO' in h.state.props), 'PASS clears TO');
});

test('vetting: zero abandons is INCONCLUSIVE (the Batch-6 gate contract) — parity over nothing certifies nothing', function () {
  installVetStubs_(0, 0);
  const out = h.call('runOutboundVettingCheck');
  assert.match(out.result, /^INCONCLUSIVE \(0 abandons/);
  assert.ok(!/^ok/.test(out.result));
});

// F43 (broad-scan 2026-10-14): Leg B certifies the callback join only
// through a called-back pair. With none -- a quiet window, or a hash-format
// drift that makes the join match nothing -- every not-called-back re-check
// passes the same equality, and the old verdict green-lit the 6c release of a
// report that would show a 0% callback rate.
test('F43: zero called-back pairs is INCONCLUSIVE, never ok -- the join was never verified', function () {
  const noPairs = JSON.stringify([
    { a_id: 'ab2', a_date: '2026-08-18', a_start: '09:00:00', o_id: null, o_date: null, o_start: null },
    { a_id: 'ab3', a_date: '2026-08-17', a_start: '10:00:00', o_id: null, o_date: null, o_start: null },
  ]);
  installVetStubs_(25, 25, makeVetConn_(noPairs));
  const out = JSON.parse(JSON.stringify(h.call('runOutboundVettingCheck')));
  assert.match(out.result, /^INCONCLUSIVE \(0 called-back pairs among the 2 most recent abandons/);
  assert.match(out.result, /HMAC_SECRET/);
  assert.equal(out.sampledCalledBack, 0);
  assert.equal(h.state.props.OUTBOUND_VETTING_FROM, '2026-08-06', 'INCONCLUSIVE keeps the window for the re-run');
});

test('vetting: a failed sample re-verification is a MISMATCH naming the call', function () {
  const conn = makeVetConn_(VET_PAIRS_, { pairVerifyCount: 0 });   // pair no longer verifies
  installVetStubs_(25, 25, conn);
  const out = h.call('runOutboundVettingCheck');
  assert.match(out.result, /^MISMATCH samples: 1\/2/);
  assert.match(out.result, /ab1/);
});

test('vetting: unavailable computes and bad props FAIL loudly; the gate is admin-only', function () {
  installVetStubs_(25, 25);
  h.ctx.computeOutboundReport_ = function () { return { meta: { available: false }, callback: {} }; };
  assert.match(h.call('runOutboundVettingCheck').result, /^FAILED \(outbound compute unavailable/);

  installVetStubs_(25, 25);
  h.ctx.computeInboundReport_ = function () { return { meta: { available: true, unmapped: true }, kpis: {} }; };
  h.state.props.OUTBOUND_VETTING_DEPT = 'CSR';
  assert.match(h.call('runOutboundVettingCheck').result, /^FAILED \(dept has no mapped queues/);

  installVetStubs_(25, 25);
  h.state.props.OUTBOUND_VETTING_FROM = 'last week';
  assert.throws(function () { h.call('runOutboundVettingCheck'); }, /YYYY-MM-DD/);

  installVetStubs_(25, 25);
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  assert.throws(function () { h.call('runOutboundVettingCheck'); }, /admin/i);
  h.state.testUser = null;
});

test('vetting: unset date props default to a ~14-day window and still run', function () {
  installVetStubs_(25, 25);
  delete h.state.props.OUTBOUND_VETTING_FROM;
  delete h.state.props.OUTBOUND_VETTING_TO;
  const out = h.call('runOutboundVettingCheck');
  assert.match(out.result, /^ok parity 25/);
  assert.match(out.result, /\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}/);
  restoreVetStubs_();   // last vetting test: hand the real computes back
});

test('outbound: no conn → unavailable; a mid-query death → unavailable with the conn closed', function () {
  h.ctx.buildDeptsByAgent_ = function () { return ROSTER_; };
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  const down = JSON.parse(JSON.stringify(h.call('computeOutboundReport_', scope_('CSR'))));
  assert.equal(down.meta.available, false);
  assert.deepEqual(down.agents, []);

  const conn = makeConn_('{}', { throwOnQuery: true });
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  const died = JSON.parse(JSON.stringify(h.call('computeOutboundReport_', scope_('CSR'))));
  assert.equal(died.meta.available, false, 'the catch path returns the clean unavailable shape');
  assert.equal(conn.closed, true, 'finally closes the connection');
});

// ══ The owner's six-point round (2026-09-15, outboundReport:v3) ════════════
//
// Five code points. Point 1 ("release it") is an operator gate, not code —
// Operator State #63 — and the per-dept CALLBACK table is parked awaiting an
// owner ruling, so neither appears here.
//
// The through-line worth pinning: every one of these four data additions has
// to land in the SQL *and* in the sheet fallback, because the two feed ONE
// shaper and the source-parity contract (outbound-fallback.test.js) compares
// them byte for byte. The shared ladder below is the mechanism that keeps the
// bucket boundaries from drifting; these tests are what keep the mechanism.

const plain_ = function (v) { return JSON.parse(JSON.stringify(v)); };

// ── (3) the time-to-callback distribution ──────────────────────────────────

test('(3) THE RULE: ONE bucketer -- both sources reach it through the episode engine, the SQL buckets nothing', function () {
  // CE-1 retired the SQL ladder (outboundBucketSql_): the Neon path now ships
  // event rows, so the delay distribution has exactly one implementation.
  assert.equal(typeof h.ctx.outboundBucketSql_, 'undefined');
  const r = runCompute_('CSR');
  assert.doesNotMatch(r.sql, /delay_sec/, 'no delay is computed in SQL any more');
  const cb = r.out.callback;
  const ladder = h.ctx.OUTBOUND_CALLBACK_BUCKETS_;
  assert.deepEqual(Object.keys(cb.delayBuckets), plain_(ladder.map(function (b) { return b.key; })));
  assert.equal(cb.delayBuckets.m15 + cb.delayBuckets.h1, 2, '30 min + 1 h own-team callbacks');
});

test('(3) the JS bucketer relies on an ASCENDING ladder — pin that it is one', function () {
  // The `d > prev` guard in outboundBucketDelays_ is defensive: the loop
  // returns on first match, so with a sorted ladder it is redundant (a
  // mutation removing it is equivalent). What is NOT redundant is the sort
  // order itself — an out-of-order ladder would silently swallow buckets.
  const ladder = h.ctx.OUTBOUND_CALLBACK_BUCKETS_;
  for (let i = 1; i < ladder.length; i++) {
    const prevMax = ladder[i - 1].maxSec;
    assert.notEqual(prevMax, null, 'only the LAST bucket may be open-ended');
    if (ladder[i].maxSec !== null) {
      assert.ok(ladder[i].maxSec > prevMax,
        'ladder must ascend: ' + ladder[i].key + ' <= ' + ladder[i - 1].key);
    }
  }
  assert.equal(ladder[ladder.length - 1].maxSec, null,
    'the final bucket must be open-ended or long delays vanish');
});

test('(3) buckets are cumulative-EXCLUSIVE, so they sum to the called-back total', function () {
  // A delay must land in exactly one bucket. If the bounds overlapped, the
  // strip would total more than the callbacks it describes.
  const b = h.ctx.outboundBucketDelays_([0, 899, 900, 901, 3600, 3601, 14400, 86400, 86401, 999999]);
  assert.deepEqual(plain_(b), { m15: 3, h1: 2, h4: 2, d1: 1, later: 2 });
  const total = Object.keys(b).reduce(function (a, k) { return a + b[k]; }, 0);
  assert.equal(total, 10, 'every non-negative delay lands in exactly one bucket');
});

test('(3) a negative or null delay is DROPPED, never bucketed', function () {
  const b = h.ctx.outboundBucketDelays_([-1, null, undefined, 60]);
  assert.equal(b.m15, 1);
  assert.equal(Object.keys(b).reduce(function (a, k) { return a + b[k]; }, 0), 1);
});

test('(3) an empty delay list yields all-zero buckets, not a missing key', function () {
  const b = h.ctx.outboundBucketDelays_([]);
  h.ctx.OUTBOUND_CALLBACK_BUCKETS_.forEach(function (x) {
    assert.equal(b[x.key], 0, 'bucket ' + x.key + ' must exist even at zero');
  });
});

// ── (2) the connected-callback rate ────────────────────────────────────────

const CB_DEPT_ = { ownersOf: { a_q_csr: ['CSR'] }, parentOf: {}, childrenOf: {} };
function shapeCb_(ev, pw) {
  return h.call('outboundShapeReport_',
    { from: '2026-08-01', to: '2026-08-19', dept: '', companyView: true },
    Object.assign({ agents: [], cbCounts: [], cbAb: [], cbOb: [], cbAns: [] }, ev), ROSTER_, CB_DEPT_, pw);
}

test('(2) THE RULE: both own-team rates divide by the SAME denominator -- the episodes', function () {
  const out = shapeCb_({
    cbAb: [[1, '2026-08-10', '08:00:00', 'a_q_csr', 'a'], [2, '2026-08-10', '08:00:00', 'a_q_csr', 'b'],
           [3, '2026-08-10', '08:00:00', 'a_q_csr', 'c'], [4, '2026-08-10', '08:00:00', 'a_q_csr', 'd']],
    cbOb: [[1, '2026-08-10', '09:00:00', 'o1', 'Ann', true], [2, '2026-08-10', '09:00:00', 'o2', 'Ann', false]],
  });
  assert.equal(out.callback.episodes, 4);
  assert.equal(out.callback.ownPct, 50);           // 2/4
  assert.equal(out.callback.ownConnectedPct, 25);  // 1/4 — NOT 1/2
});

test('(2) the connected rate can never exceed the own rate (it is a strict subset)', function () {
  [[true, true], [true, false], [false, false]].forEach(function (pair) {
    const out = shapeCb_({
      cbAb: [[1, '2026-08-10', '08:00:00', 'a_q_csr', 'a'], [2, '2026-08-10', '08:00:00', 'a_q_csr', 'b']],
      cbOb: [[1, '2026-08-10', '09:00:00', 'o1', 'Ann', pair[0]], [2, '2026-08-10', '09:00:00', 'o2', 'Ann', pair[1]]],
    });
    assert.ok(out.callback.ownConnectedPct <= out.callback.ownPct,
      'connected ' + out.callback.ownConnectedPct + '% > own ' + out.callback.ownPct + '%');
  });
});

test('(2) an all-anonymous window yields NULL rates, not 0% — nothing was trackable', function () {
  const out = shapeCb_({ cbCounts: [{ w: 'cur', kind: 'queue', anon: true, q: 'a_q_csr', n: 6 }] });
  assert.equal(out.callback.abandonedTotal, 6);
  assert.equal(out.callback.episodes, 0);
  assert.equal(out.callback.ownPct, null, '0% would read as a failure to call back');
  assert.equal(out.callback.ownConnectedPct, null);
});

test('(2) the PRIOR block carries the connected rate too, so the tile gets a real delta', function () {
  const out = shapeCb_({
    cbAb: [[1, '2026-08-10', '08:00:00', 'a_q_csr', 'a'],
           [5, '2026-07-20', '08:00:00', 'a_q_csr', 'p'], [6, '2026-07-20', '08:00:00', 'a_q_csr', 'q']],
    cbOb: [[1, '2026-08-10', '09:00:00', 'o1', 'Ann', true], [5, '2026-07-20', '09:00:00', 'o5', 'Ann', true]],
  }, { from: '2026-07-14', to: '2026-07-31' });
  assert.equal(out.callbackPrior.episodes, 2);
  assert.equal(out.callbackPrior.ownPct, 50);
  assert.equal(out.callbackPrior.ownConnectedPct, 50);
});

// ── (4) the unconnected ring split ─────────────────────────────────────────

test('(4) THE RULE: an unconnected call with NO ring is UNKNOWN, never filed as brief', function () {
  // 10 calls: 4 connected, 3 brief, 2 real, and 1 with no ring at all.
  const out = h.call('outboundShapeReport_',
    { from: 'a', to: 'b', dept: '', companyView: true },
    { agents: [{ agent: 'Ann', ob_total: 10, ob_connected: 4,
        ob_unconn_brief: 3, ob_unconn_real: 2, ob_talk_sec: 100, attempts: 12 }],
      callback: {} },
    { Ann: ['CSR'] });
  const a = out.agents[0];
  assert.equal(a.obUnconnectedBrief, 3);
  assert.equal(a.obUnconnectedReal, 2);
  assert.equal(a.obUnconnectedUnknown, 1,
    'the unclassified remainder must stay visible, not be absorbed into a bucket');
  assert.equal(a.obUnconnectedBrief + a.obUnconnectedReal + a.obUnconnectedUnknown,
    a.obTotal - a.obConnected, 'the split must account for every unconnected call');
});

test('(4) THE BOUNDARY: a ring of exactly the threshold is a REAL attempt, not brief', function () {
  // The SQL says `ring_seconds < N` / `>= N`. The fallback must agree
  // EXACTLY, and only on the Neon-down path — where nobody would notice a
  // one-character drift. This is the pin that makes the two comparable.
  const N = h.ctx.OUTBOUND_BRIEF_RING_SEC_;
  assert.equal(h.ctx.outboundClassifyRing_(N - 1), 'brief');
  assert.equal(h.ctx.outboundClassifyRing_(N), 'real', 'the boundary belongs to REAL');
  assert.equal(h.ctx.outboundClassifyRing_(N + 1), 'real');
  assert.equal(h.ctx.outboundClassifyRing_(0), 'brief');
});

test('(4) a blank / non-numeric ring is UNKNOWN, never a default bucket', function () {
  ['', null, undefined, 'n/a'].forEach(function (v) {
    assert.equal(h.ctx.outboundClassifyRing_(v), 'unknown', 'input ' + JSON.stringify(v));
  });
});

test('(4) the fallback classifies through the SAME helper the boundary pin covers', function () {
  assert.match(OB_SRC, /var cls = outboundClassifyRing_\(row\[8\]\);/,
    'the sheet fallback must not re-implement the ring boundary inline — that '
    + 'is how the two paths drift on a path nobody watches');
});

test('(4) the unknown remainder can never go negative on inconsistent input', function () {
  const out = h.call('outboundShapeReport_',
    { from: 'a', to: 'b', dept: '', companyView: true },
    { agents: [{ agent: 'Ann', ob_total: 2, ob_connected: 2,
        ob_unconn_brief: 5, ob_unconn_real: 5, ob_talk_sec: 0, attempts: 2 }], callback: {} },
    { Ann: ['CSR'] });
  assert.equal(out.agents[0].obUnconnectedUnknown, 0);
});

test('(4) the split rolls up into the scope KPIs and carries its threshold', function () {
  const out = h.call('outboundShapeReport_',
    { from: 'a', to: 'b', dept: '', companyView: true },
    { agents: [
        { agent: 'Ann', ob_total: 6, ob_connected: 2, ob_unconn_brief: 3, ob_unconn_real: 1, ob_talk_sec: 60, attempts: 6 },
        { agent: 'Bob', ob_total: 4, ob_connected: 1, ob_unconn_brief: 0, ob_unconn_real: 2, ob_talk_sec: 30, attempts: 4 },
      ], callback: {} },
    { Ann: ['CSR'], Bob: ['CSR'] });
  assert.equal(out.kpis.obUnconnectedBrief, 3);
  assert.equal(out.kpis.obUnconnectedReal, 3);
  assert.equal(out.kpis.obUnconnectedUnknown, 1);
  assert.equal(out.kpis.briefRingSec, h.ctx.OUTBOUND_BRIEF_RING_SEC_,
    'the client labels the tiles with this threshold — it must ship, not be hardcoded there');
});

// ── (6) callback rate by abandon hour ──────────────────────────────────────

test('(6) THE RULE: the hour cut and the daily series describe the SAME episodes', function () {
  const out = shapeCb_({
    cbAb: [[1, '2026-08-10', '08:00:00', 'a_q_csr', 'a'], [2, '2026-08-10', '08:30:00', 'a_q_csr', 'b'],
           [3, '2026-08-11', '09:00:00', 'a_q_csr', 'c']],
    cbOb: [[1, '2026-08-10', '09:00:00', 'o1', 'Ann', true]],
  });
  const dayN = out.daily.reduce(function (a, r) { return a + r.episodes; }, 0);
  const hourN = out.callbackByHour.reduce(function (a, r) { return a + r.episodes; }, 0);
  assert.equal(dayN, hourN, 'two cuts of one window must total alike');
  assert.deepEqual(plain_(out.callbackByHour), [
    { hour: 8, episodes: 2, own: 1, ratePct: 50 }, { hour: 9, episodes: 1, own: 0, ratePct: 0 }]);
});

test('(6) an hour only exists where an episode started -- no zero-episode hour is emitted', function () {
  const out = shapeCb_({ cbAb: [[1, '2026-08-10', '13:00:00', 'a_q_csr', 'a']] });
  assert.deepEqual(plain_(out.callbackByHour), [{ hour: 13, episodes: 1, own: 0, ratePct: 0 }]);
  assert.ok(out.callbackByHour.every(function (r) { return r.episodes > 0; }));
});

test('(6) a payload with no hour data yields [], so the client hides the strip', function () {
  const out = h.call('outboundShapeReport_',
    { from: 'a', to: 'b', dept: '', companyView: true }, { agents: [], callback: {} }, {});
  assert.deepEqual(plain_(out.callbackByHour), []);
});

// ── (5) the email ──────────────────────────────────────────────────────────

const fs_ = require('fs');
const path_ = require('path');
const OB_SRC = fs_.readFileSync(path_.join(__dirname, '..', '..', 'apps-script',
  'department-dashboard', 'OutboundReport.gs'), 'utf8');

test('(5) the email goes through sendAppEmail_ and the banded EmailKit shell', function () {
  // R28 (BCC the first admin) and R30 (every shell caller passes `band`) are
  // swept repo-wide by app-email/email-kit-v2; pinned here too so a local
  // edit fails in the suite that owns this file.
  assert.match(OB_SRC, /function sendOutboundReportEmail\(req\)/);
  assert.match(OB_SRC, /sendAppEmail_\(\{ to: email,/,
    'never MailApp.sendEmail directly — it would skip the BCC rule');
  assert.match(OB_SRC, /ekShellHtml_\(\{\s*\n\s*band:/,
    'R30: the shell caller must pass a band');
});

test('(5) the email RECOMPUTES through the shared resolver — it cannot drift from the screen', function () {
  assert.match(OB_SRC,
    /function sendOutboundReportEmail\(req\) \{\s*\n\s*const scope = outboundResolveRequest_\(req\);/,
    'the email must inherit the vetting gate + per-dept pinning, not re-derive them');
  assert.match(OB_SRC, /const data = computeOutboundReport_\(scope\);/,
    'recompute, never trust a client-supplied payload');
  assert.match(OB_SRC, /logReportUsage_\('outbound:email'/,
    'a send is a usage event (INV-01 append-only carve-out)');
});

test('F31: the email carries the caveats the web report shows -- unmapped, sheet fallback, lagging data', function () {
  assert.deepEqual(Array.from(h.ctx.obEmailCaveats_({ meta: {}, callback: {} })), [], 'a clean report emails no caveat');
  const all = Array.from(h.ctx.obEmailCaveats_({
    meta: { unmapped: true, department: 'Billing', fallbackSource: 'sheet', fallbackThrough: '2026-10-12' },
    callback: { dataLagging: true, dataThrough: '2026-10-11' } }));
  assert.equal(all.length, 3);
  assert.match(all[0], /No queues are mapped for Billing/);
  assert.match(all[1], /Outbound Calls tab \(through 2026-10-12\)/);
  assert.match(all[2], /loaded through 2026-10-11/);
  assert.equal(h.ctx.obEmailCaveats_({ meta: {}, callback: { dataLagging: true } }).length, 0,
    'lagging with no date to name says nothing (the client rule)');
  // The flag: one helper, applied on BOTH paths -- the email calls the
  // uncached compute directly, which never set it.
  const saved = h.ctx.inboundQueuesForDept_;
  try {
    h.ctx.inboundQueuesForDept_ = function () { return []; };
    assert.equal(h.ctx.obMarkUnmapped_({ dept: 'Billing', companyView: false }, { meta: {} }).meta.unmapped, true);
    assert.equal(h.ctx.obMarkUnmapped_({ dept: '', companyView: true }, { meta: {} }).meta.unmapped, undefined,
      'the company view is never unmapped');
    h.ctx.inboundQueuesForDept_ = function () { return ['A_Q_X']; };
    assert.equal(h.ctx.obMarkUnmapped_({ dept: 'CSR', companyView: false }, { meta: {} }).meta.unmapped, undefined);
  } finally { h.ctx.inboundQueuesForDept_ = saved; }
  const send = OB_SRC.slice(OB_SRC.indexOf('function sendOutboundReportEmail('));
  assert.match(send, /obMarkUnmapped_\(scope, data\);[\s\S]{0,120}const caveats = obEmailCaveats_\(data\);/);
  assert.match(send, /ekCalloutHtml_\('Read this first', caveats\.map\(ekEsc_\)\.join\('<br>'\), 'warn'\)/,
    'rendered first, escaped, in the warn callout');
  assert.match(OB_SRC, /const data = computeOutboundReport_\(scope\);\s*data\.meta\.computeMs[\s\S]{0,200}obMarkUnmapped_\(scope, data\);/,
    'the web path keeps the flag');
});

test('(5) the delay table stays QUIET when there is nothing to distribute', function () {
  assert.equal(h.ctx.outboundEmailDelayTable_(null, 0), '');
  assert.equal(h.ctx.outboundEmailDelayTable_({ m15: 0 }, 0), '',
    'zero callbacks must not render an all-zero table reading as "all slow"');
  const html = h.ctx.outboundEmailDelayTable_({ m15: 3, h1: 1, h4: 0, d1: 0, later: 0 }, 4);
  assert.match(html, /within 15 min/);
  assert.match(html, /75%/, 'the share of callbacks, not a raw count alone');
});

// ══ probeOutboundAnswerQuality — STEP 1 of the answer-quality work ═════════
//
// docs/outbound-callback-dept-plan.md Part 2. The probe exists to answer ONE
// question with data: is the ring distribution on connected calls bimodal,
// with a tight spike at the carrier's no-answer timeout? If it is, a
// voicemail threshold is defensible; if it is not, the probe must REFUSE to
// hand over a number. So the tests below spend most of their effort on the
// refusals — a probe that only knows how to say yes is worse than none,
// because its "yes" carries no information.

// ── The pure spike detector ────────────────────────────────────────────────

// Builds a sparse [{sec, n}] histogram from a {sec: n} literal.
function hist_(map) {
  return Object.keys(map).map(function (k) { return { sec: Number(k), n: map[k] }; });
}
// A realistic shape: a broad human cluster over 1-10s plus a tight timeout
// spike at 24-26s. `scale` multiplies everything so the sample-size gate can
// be crossed or not without changing the SHAPE.
function bimodal_(scale, peakSec) {
  peakSec = peakSec || 25;
  const m = {};
  [12, 20, 26, 30, 28, 24, 18, 14, 10, 8].forEach(function (n, i) { m[i + 1] = n * scale; });
  // The shoulders clear half of the peak, so the FWHM band is 24..26 --
  // the multi-second case. The single-second case has its own test.
  m[peakSec - 1] = 50 * scale; m[peakSec] = 90 * scale; m[peakSec + 1] = 48 * scale;
  return m;
}
function total_(map) {
  return Object.keys(map).reduce(function (a, k) { return a + map[k]; }, 0);
}

test('probe/spike: a real bimodal distribution yields the band off the measured spike', function () {
  const m = bimodal_(3);
  const s = JSON.parse(JSON.stringify(h.ctx.obProbeRingSpike_(hist_(m), total_(m))));
  assert.equal(s.spike, true);
  assert.equal(s.reason, 'ok');
  assert.equal(s.peakSec, 25);
  // FWHM: 24 and 26 both clear half of 270, so the band is 24..26.
  assert.equal(s.leftSec, 24);
  assert.equal(s.rightSec, 26);
  assert.equal(s.widthSec, 3);
  // The plan's two parameters, read straight off the spike.
  assert.equal(s.suggestedVmRingSec, 24, 'the threshold is the LEFT edge, not the peak');
  assert.equal(s.suggestedToleranceSec, 1, 'the tolerance is the half-width');
  assert.ok(s.belowShare > 0.15, 'the human cluster below the spike is what makes it bimodal');
});

test('probe/spike: REFUSES a sample too small to mean anything', function () {
  // The same SHAPE, a tenth of the mass: a textbook spike over 38 calls is
  // still 38 calls.
  const m = { 1: 3, 2: 5, 3: 6, 4: 5, 5: 4, 24: 5, 25: 9, 26: 4 };
  assert.ok(total_(m) < 200, 'fixture must sit under the gate');
  const s = h.ctx.obProbeRingSpike_(hist_(m), total_(m));
  assert.equal(s.spike, false);
  assert.equal(s.reason, 'too-few-rows');
  assert.equal(s.suggestedVmRingSec, null, 'no number is offered on a refusal');
  assert.match(h.ctx.obProbeSpikeHint_(s), /widen OUTBOUND_PROBE_FROM/);
});

test('probe/spike: REFUSES a flat distribution — the plan\'s "say so" case', function () {
  // Every second equally likely: there is no timeout to find.
  const m = {};
  for (let i = 1; i <= 60; i++) m[i] = 20;
  const s = h.ctx.obProbeRingSpike_(hist_(m), total_(m));
  assert.equal(s.spike, false);
  assert.equal(s.reason, 'flat');
  assert.match(h.ctx.obProbeSpikeHint_(s), /distribution is flat, so no threshold is defensible/);
});

test('probe/spike: a human cluster TALLER than the spike is still bimodal', function () {
  // The case that matters most in practice and that a global-max peak
  // search gets wrong: most calls are answered by people, so the human mode
  // (700 at 4s) towers over the timeout spike (150 at 25s). The spike is
  // sought in the at-or-above-floor region precisely so this still reads as
  // bimodal instead of "the modal ring is 4s".
  const m = { 1: 40, 2: 120, 3: 300, 4: 700, 5: 260, 6: 100, 7: 40, 8: 20,
              24: 90, 25: 150, 26: 85 };
  const s = h.ctx.obProbeRingSpike_(hist_(m), total_(m));
  assert.equal(s.spike, true);
  assert.equal(s.peakSec, 25, 'the 700-call bucket at 4s must not become the peak');
  assert.equal(s.suggestedVmRingSec, 24);
  assert.ok(s.belowShare > 0.5, 'the human cluster is the mass below, not a competitor');
});

test('probe/spike: nothing rings past the floor → no candidate timeout', function () {
  const m = { 1: 200, 2: 400, 3: 500, 4: 300, 5: 150 };
  const s = h.ctx.obProbeRingSpike_(hist_(m), total_(m));
  assert.equal(s.spike, false);
  assert.equal(s.reason, 'empty-region');
  assert.match(h.ctx.obProbeSpikeHint_(s), /no candidate timeout to measure/);
});

test('probe/spike: REFUSES a high peak with NO cluster below it (not bimodal)', function () {
  // Everything piles at 25s and nothing rings short. One mode is not two;
  // the voicemail story requires people AND machines.
  const m = { 24: 60, 25: 900, 26: 50, 40: 5, 45: 5 };
  const s = h.ctx.obProbeRingSpike_(hist_(m), total_(m));
  assert.equal(s.spike, false);
  assert.equal(s.reason, 'unimodal');
  assert.match(h.ctx.obProbeSpikeHint_(s), /no human cluster/);
  // One decimal, so a refusal never reads as a contradiction (the live run
  // printed "only 8% (need 8%)" for 7.6% vs 8.0%).
  assert.match(h.ctx.obProbeSpikeHint_(s), /\d\.\d% of connects ring SHORTER/);
});

test('probe/spike: REFUSES a broad hump at the right place (a cluster, not a timeout)', function () {
  // Mass spread over ~20 seconds around 30s: plausible-looking, and exactly
  // the shape a half-open threshold would misread as a hard timeout.
  const m = { 1: 60, 2: 80, 3: 90, 4: 70, 5: 50, 6: 40, 7: 30, 8: 20 };
  for (let i = 20; i <= 42; i++) m[i] = 60 + (i === 31 ? 20 : 0);
  const s = h.ctx.obProbeRingSpike_(hist_(m), total_(m));
  assert.equal(s.spike, false);
  assert.equal(s.reason, 'too-wide');
  assert.match(h.ctx.obProbeSpikeHint_(s), /broad cluster, not a fixed timeout/);
});

test('probe/spike: REFUSES a tight spike too small to build a rule on', function () {
  // A genuine narrow spike at 25s, but it is ~3% of connects. Real, and not
  // worth reclassifying a report over.
  const m = {};
  for (let i = 1; i <= 10; i++) m[i] = 200;
  m[25] = 70;
  const s = h.ctx.obProbeRingSpike_(hist_(m), total_(m));
  assert.equal(s.spike, false);
  assert.equal(s.reason, 'spike-too-small');
  assert.match(h.ctx.obProbeSpikeHint_(s), /too little to build a rule on/);
  // The live refusal's exact shape: 7.6% against an 8.0% floor must not both
  // render as "8%". A refusal has to be legible as a refusal.
  const live = h.ctx.obProbeSpikeHint_({ reason: 'spike-too-small', spikeShare: 0.076 });
  assert.match(live, /only 7\.6% of connects \(need 8\.0%\)/);
});

test('probe/spike: a zero median bucket is unbounded prominence, not a crash', function () {
  // Concentrated data leaves most of the 61 buckets empty, so the median IS
  // zero — the ratio gate must not divide by it, and the JSON must not carry
  // an Infinity (JSON.stringify turns it into null silently).
  const m = { 2: 300, 3: 200, 24: 120, 25: 400, 26: 110 };
  const s = JSON.parse(JSON.stringify(h.ctx.obProbeRingSpike_(hist_(m), total_(m))));
  assert.equal(s.baseline, 0);
  assert.equal(s.ratio, null, 'reported as null, and the share/width gates carry the decision');
  assert.equal(s.spike, true);
  // The shoulders here sit UNDER half the peak, so the measured spike is a
  // single second and the tolerance is 0. Reported as measured rather than
  // padded to look safer -- a fabricated width is a fabricated parameter.
  assert.equal(s.leftSec, 25);
  assert.equal(s.rightSec, 25);
  assert.equal(s.suggestedVmRingSec, 25);
  assert.equal(s.suggestedToleranceSec, 0);
});

test('probe/spike: out-of-domain buckets are ignored, not folded into the edges', function () {
  const m = bimodal_(3);
  const rows = hist_(m).concat([{ sec: 90, n: 5000 }, { sec: -3, n: 5000 }, { sec: null, n: 9 }]);
  const s = h.ctx.obProbeRingSpike_(rows, total_(m));
  assert.equal(s.peakSec, 25, 'a 90s row must not become the peak by clamping to 60');
  assert.equal(s.spike, true);
});

// ── The review sampler (Step 1b ground truth) ──────────────────────────────

function revRows_() {
  // One row per stratum, with ring values that would GIVE THE STRATUM AWAY if
  // they reached the worksheet.
  return [
    { stratum: 'A-instant', callDate: '2026-09-02', time: '09:14:00', agent: 'Ann A', ext: '101', dept: 'CSR',
      ring: 0, talk: 120, attempts: 1, connected: true },
    { stratum: 'B-human', callDate: '2026-09-03', time: '10:01:00', agent: 'Bob B', ext: '102', dept: 'Sales',
      ring: 6, talk: 90, attempts: 1, connected: true },
    { stratum: 'C-inband', callDate: '2026-09-04', time: '11:22:00', agent: 'Cid C', ext: '103', dept: 'CSR',
      ring: 31, talk: 35, attempts: 1, connected: true },
    { stratum: 'D-above', callDate: '2026-09-05', time: '12:40:00', agent: 'Dee D', ext: '104', dept: 'Power',
      ring: 44, talk: 20, attempts: 1, connected: true },
    { stratum: 'E-unconnected', callDate: '2026-09-08', time: '13:05:00', agent: 'Eve E', ext: '105', dept: 'Sales',
      ring: 28, talk: null, attempts: 3, connected: false },
  ];
}

test('review: the worksheet is BLINDED — no ring, talk or stratum reaches it', function () {
  const rows = h.ctx.obReviewShuffleAndToken_(revRows_(), function () { return 0.5; });
  const ws = h.ctx.obReviewGridToTsv_(h.ctx.obReviewWorksheetGrid_(rows));
  // The locator fields must be there, or the operator cannot find the call.
  assert.match(ws, /Ann A/);
  assert.match(ws, /2026-09-04\t11:22:00/, 'date and time must locate the recording');
  // And the hypothesis must NOT be.
  ['A-instant', 'B-human', 'C-inband', 'D-above', 'E-unconnected'].forEach(function (id) {
    assert.ok(ws.indexOf(id) === -1, 'the worksheet must not name the stratum: ' + id);
  });
  const head = ws.split('\n')[0];
  assert.ok(!/ring/i.test(head) && !/talk/i.test(head),
    'no ring or talk column may appear in the worksheet header: ' + head);
  // A ring of 31 in a labelling sheet is the answer written next to the
  // question. Checked per row, since a bare "31" could appear in a date.
  ws.split('\n').slice(1).forEach(function (line) {
    const cells = line.split('\t');
    assert.equal(cells.length, h.ctx.OB_REVIEW_WS_HEADER_.length,
      'every row carries the header column count');
    assert.ok(cells.indexOf('31') === -1 && cells.indexOf('44') === -1,
      'a ring value must not appear as a cell: ' + line);
  });
});

test('review: the recording link is a TEMPLATE, and renders as a bare URL', function () {
  const row = { callDate: '2026-09-21', time: '16:55:00', agent: 'Ann A', ext: '101' };
  const t = 'https://admin.8x8.com/recordings?date={date}&ext={ext}&q={agent}';
  const url = h.ctx.obReviewRecordingUrl_(t, row);
  assert.equal(url, 'https://admin.8x8.com/recordings?date=2026-09-21&ext=101&q=Ann%20A',
    'placeholders substitute and each value is URI-encoded');
  // The trap: a =HYPERLINK() formula would be neutralised by sheetSafeCell_
  // into visible text, so the cell must be a bare URL that Sheets auto-links.
  assert.ok(!/^=/.test(url), 'never a formula');
  assert.equal(h.ctx.sheetSafeCell_(url), url,
    'and it must survive the injection guard unchanged, or the link breaks');
});

test('review: no template means no link, and a non-URL template is refused', function () {
  const row = { callDate: '2026-09-21', time: '16:55:00', agent: 'Ann A', ext: '101' };
  ['', null, undefined, '   '].forEach(function (t) {
    assert.equal(h.ctx.obReviewRecordingUrl_(t, row), '', 'absent template -> empty cell');
  });
  // A stray non-http value must not reach a cell as if it were a link.
  assert.equal(h.ctx.obReviewRecordingUrl_('javascript:alert(1)', row), '');
  assert.equal(h.ctx.obReviewRecordingUrl_('admin.8x8.com/{date}', row), '',
    'a scheme-less template is refused rather than rendered half-built');
});

test('review: the Label column constant actually points at the Label column', function () {
  // Not a tautology, unlike deriving a fixture from the same constant: this
  // pins the constant against the HEADER TEXT, so a wrong index bites even
  // though every fixture and the tally read it from the same place.
  assert.match(h.ctx.OB_REVIEW_WS_HEADER_[h.ctx.OB_REVIEW_LABEL_COL_ - 1], /^Label/,
    'OB_REVIEW_LABEL_COL_ must index the Label column, or the scorer tallies the wrong cell');
  // And the two columns the listener fills are the last two, so a new column
  // cannot be inserted between them and the label.
  assert.equal(h.ctx.OB_REVIEW_WS_HEADER_.length, h.ctx.OB_REVIEW_LABEL_COL_ + 1,
    'Notes is expected to follow Label as the final column');
});

test('review: {callid} is NOT a supported placeholder', function () {
  // Supporting it would mean selecting call_id, trading this tool's
  // no-call-id property for a link that cannot resolve anyway -- the CDR
  // Call ID is numeric, the recording id is a UUID.
  const row = { callDate: '2026-09-21', time: '16:55:00', agent: 'A', ext: '1' };
  const out = h.ctx.obReviewRecordingUrl_('https://x/{callid}', row);
  assert.equal(out, 'https://x/{callid}',
    'an unsupported placeholder is left literal, never silently filled');
  assert.ok(!/call_id/.test(String(h.ctx.obReviewRecordingUrl_)),
    'and the helper must not reach for a call id');
});

test('review: the link column does not break the blinding', function () {
  const rows = h.ctx.obReviewShuffleAndToken_(revRows_(), function () { return 0.5; });
  const ws = h.ctx.obReviewGridToTsv_(h.ctx.obReviewWorksheetGrid_(
    rows, 'https://admin.8x8.com/recordings?date={date}&ext={ext}'));
  assert.match(ws, /admin\.8x8\.com/, 'the link renders');
  ['A-instant', 'C-inband'].forEach(function (id) {
    assert.ok(ws.indexOf(id) === -1, 'still no stratum in the worksheet: ' + id);
  });
  ws.split('\n').slice(1).forEach(function (line) {
    const cells = line.split('\t');
    assert.ok(cells.indexOf('31') === -1 && cells.indexOf('44') === -1,
      'and still no ring value: ' + line);
  });
});

test('review: the key carries the stratum and joins back on Token', function () {
  const rows = h.ctx.obReviewShuffleAndToken_(revRows_(), function () { return 0.5; });
  const key = h.ctx.obReviewGridToTsv_(h.ctx.obReviewKeyGrid_(rows));
  assert.match(key, /C-inband/);
  assert.match(key, /\t31\t/, 'the key is where the ring belongs');
  const wsTokens = h.ctx.obReviewGridToTsv_(h.ctx.obReviewWorksheetGrid_(rows)).split('\n').slice(1)
    .map(function (l) { return l.split('\t')[0]; }).sort();
  const keyTokens = key.split('\n').slice(1)
    .map(function (l) { return l.split('\t')[0]; }).sort();
  assert.deepEqual(keyTokens, wsTokens, 'every worksheet row must be resolvable in the key');
  assert.equal(new Set(keyTokens).size, keyTokens.length, 'tokens must be unique');
});

test('review: tokens are assigned AFTER the shuffle, so their order leaks nothing', function () {
  // A reversing "shuffle" (always pick index 0) makes the property checkable:
  // if tokens were assigned before shuffling, R01 would still sit on the
  // A-instant row. Assigned after, it must land on whatever moved to front.
  const rows = h.ctx.obReviewShuffleAndToken_(revRows_(), function () { return 0; });
  const first = rows[0];
  assert.equal(first.token, 'R01');
  assert.notEqual(first.stratum, 'A-instant',
    'R01 must not be pinned to the first stratum — that is the leak this ordering prevents');
  // And every input row still has exactly one token.
  assert.equal(rows.length, 5);
  assert.equal(new Set(rows.map(function (r) { return r.token; })).size, 5);
});

test('review: agent names from the CDR feed are neutralised for the paste target', function () {
  const rows = h.ctx.obReviewShuffleAndToken_([
    { stratum: 'C-inband', callDate: '2026-09-04', time: '11:22:00',
      agent: '=HYPERLINK("http://x","clickme")', ext: '@101', dept: '+CSR', ring: 31, talk: 35,
      attempts: 1, connected: true },
    { stratum: 'B-human', callDate: '2026-09-05', time: '09:00:00',
      agent: 'Tab\tInjected', ext: '5\t5', dept: 'Sales', ring: 5, talk: 60, attempts: 1, connected: true },
  ], function () { return 0.5; });
  const ws = h.ctx.obReviewGridToTsv_(h.ctx.obReviewWorksheetGrid_(rows));
  assert.match(ws, /'=HYPERLINK/, 'a formula-shaped agent name is prefixed (sheetSafeCell_)');
  assert.match(ws, /'\+CSR/, 'and so is a formula-shaped department');
  ws.split('\n').forEach(function (line) {
    assert.equal(line.split('\t').length, h.ctx.OB_REVIEW_WS_HEADER_.length,
      'an embedded tab must be flattened or it shifts every column after it: ' + line);
  });
});

test('review: the strata mirror Step 1b and never select on the thing being inferred', function () {
  const strata = h.ctx.OB_REVIEW_STRATA_;
  assert.equal(strata.length, 6);
  // Joined rather than deepEqual: the array crosses the vm realm boundary, so
  // a structural compare fails on reference identity (the harness trap).
  assert.equal(strata.map(function (s) { return s.id; }).join('|'),
    'A-instant|B-human|B2-shoulder|C-inband|D-above|E-unconnected');
  // The whole methodological point: a stratum may select on stored facts
  // (connected, ring, talk) and never on a voicemail judgement.
  strata.forEach(function (st) {
    assert.match(st.sql, /^(connected|NOT connected)/,
      st.id + ' must key off the stored connected flag');
    assert.ok(!/voicemail|vm|machine/i.test(st.sql),
      st.id + ' must not select on the label being tested: ' + st.sql);
  });
  // C is the measured band from the 09-18 histogram. Looked up by ID, not by
  // position -- inserting B2 moved C's index and broke the old assertion.
  const cBand = strata.filter(function (st) { return st.id === 'C-inband'; })[0];
  assert.ok(cBand, 'the in-band stratum must exist');
  assert.match(cBand.sql, /ring_seconds BETWEEN 20 AND 32/);
});

test('review: the sampler emits NO caller identity', function () {
  // The convention this tool was expected to break, and does not: a recording
  // is found by agent + time, so no number, hash or call id is needed. A pin,
  // because a later "add the call id, it is handy" would be invisible.
  const fn = OB_SRC.slice(OB_SRC.indexOf('function sampleOutboundCallsForReview'),
    OB_SRC.indexOf('// probeOutboundAnswerQuality --'));
  assert.ok(fn.length > 200, 'the function must be found for this pin to mean anything');
  [/callee_hash/, /\bcall_id\b/, /caller_hash/, /phone_hash/, /phone_number/].forEach(function (re) {
    assert.ok(!re.test(fn), 'the review sampler must not select ' + re);
  });
  // Identifiers, not the WORD: the operator instructions legitimately say to
  // find the recording in the phone system, and an earlier version of this
  // pin failed on that prose — a pin that fires on documentation teaches
  // people to weaken it.
  assert.match(fn, /phone system/, 'the locator instructions are expected prose here');
  // And the two TSV writers cannot leak one either.
  assert.ok(!/hash|call_id|phone/i.test(String(h.ctx.obReviewGridToTsv_(
    h.ctx.obReviewWorksheetGrid_(
      h.ctx.obReviewShuffleAndToken_(revRows_(), function () { return 0.5; }))))));
});

test('review: a start timestamp that will not parse still yields a locator', function () {
  assert.equal(h.ctx.obReviewStartParts_('2026-09-04 09:05:07').time, '09:05:07');
  assert.equal(h.ctx.obReviewStartParts_('9:05').time, '09:05:00', 'padded, seconds defaulted');
  assert.equal(h.ctx.obReviewStartParts_('garbage').time, 'garbage',
    'an unparseable start is passed through — a bad locator beats a blank one');
  assert.equal(h.ctx.obReviewStartParts_(null).time, '');
});

// ── The window anchor, the Wilson interval and the verdict rule ────────────

function propsOf_(map) {
  return { getProperty: function (k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; } };
}
// 2026-09-22T18:00Z — so "yesterday" in America/Chicago is 2026-09-21.
const NOW_ = Date.UTC(2026, 8, 22, 18, 0, 0);

test('window: an UNSET window ends at the latest date the data holds', function () {
  const w = h.ctx.obProbeWindow_(propsOf_({}), NOW_, '2026-09-18');
  assert.equal(w.to, '2026-09-18', 'the anchor pulls the window back off the empty tail');
  assert.equal(w.from, '2026-08-22', '28 days inclusive, counted back from the anchor');
  assert.equal(w.anchoredTo, true);
});

test('window: the anchor is CAPPED at yesterday — the P16 rule', function () {
  // A mid-day import lands a PARTIAL today. max(call_date) is then today, and
  // measuring it is exactly the bug P16 recorded, so the anchor must not
  // widen the window past yesterday.
  const w = h.ctx.obProbeWindow_(propsOf_({}), NOW_, '2026-09-22');
  assert.equal(w.to, '2026-09-21', 'today must never become the window end');
  assert.equal(w.anchoredTo, false, 'and the result is not reported as anchored');
  // A FUTURE anchor (a clock-skewed or bad row) is likewise capped.
  assert.equal(h.ctx.obProbeWindow_(propsOf_({}), NOW_, '2026-12-01').to, '2026-09-21');
});

test('window: an EXPLICIT window is never moved by the anchor', function () {
  const w = h.ctx.obProbeWindow_(
    propsOf_({ OUTBOUND_PROBE_FROM: '2026-07-01', OUTBOUND_PROBE_TO: '2026-07-31' }),
    NOW_, '2026-09-18');
  assert.equal(w.from, '2026-07-01');
  assert.equal(w.to, '2026-07-31', 'a date the operator typed is a decision, not a default');
});

test('window: a missing or malformed anchor falls back to the calendar default', function () {
  assert.equal(h.ctx.obProbeWindow_(propsOf_({}), NOW_, null).to, '2026-09-21');
  assert.equal(h.ctx.obProbeWindow_(propsOf_({}), NOW_, 'garbage').to, '2026-09-21');
  assert.equal(h.ctx.obProbeWindow_(propsOf_({}), NOW_).to, '2026-09-21');
});

test('window: an invalid explicit window still throws before any connection', function () {
  assert.throws(function () {
    h.ctx.obProbeWindow_(propsOf_({ OUTBOUND_PROBE_FROM: '2026-09-30', OUTBOUND_PROBE_TO: '2026-09-01' }),
      NOW_, '2026-09-18');
  }, /from <= to/);
});

test('wilson: the interval never leaves [0,1] and never collapses at the edges', function () {
  // The two cases a normal approximation gets wrong, which is why this is
  // Wilson: a unanimous small sample, and a zero-success one.
  const all = h.ctx.obWilsonInterval_(20, 20);
  assert.equal(all.share, 1);
  assert.ok(all.hi <= 1, 'cannot exceed 100%, got ' + all.hi);
  assert.ok(all.lo > 0.8 && all.lo < 1, 'a unanimous n=20 still has a lower bound, got ' + all.lo);
  const none = h.ctx.obWilsonInterval_(0, 20);
  assert.equal(none.share, 0);
  assert.ok(none.lo >= 0 && none.hi > 0,
    'zero successes must still carry width, got ' + none.lo + '..' + none.hi);
  // And it narrows with n, which is the whole argument for weighting stratum C.
  const at12 = h.ctx.obWilsonInterval_(9, 12), at20 = h.ctx.obWilsonInterval_(15, 20);
  assert.ok(at20.halfWidthPts < at12.halfWidthPts,
    'n=20 must be tighter than n=12 at the same share');
  assert.equal(h.ctx.obWilsonInterval_(1, 0), null, 'nonsense input returns null, never a number');
  assert.equal(h.ctx.obWilsonInterval_(5, 3), null);
});

test('tally: a BLANK label is never folded into "not voicemail"', function () {
  // Folding blanks in would bias the one share the audit measures, toward
  // refusing the band. They are counted separately instead.
  // Built through the real grid builder so the Label lands in the real Label
  // column -- a literal row would silently drift when a column is added.
  const ws = [h.ctx.OB_REVIEW_WS_HEADER_].concat([
    ['R01', 'voicemail'], ['R02', ''], ['R03', 'HUMAN'], ['R04', 'banana'],
  ].map(function (pair) {
    const row = h.ctx.OB_REVIEW_WS_HEADER_.map(function () { return ''; });
    row[0] = pair[0];
    row[h.ctx.OB_REVIEW_LABEL_COL_ - 1] = pair[1];
    return row;
  }));
  const key = [
    h.ctx.OB_REVIEW_KEY_HEADER_,
    ['R01', 'C-inband', 31, 35, 1, 'yes'],
    ['R02', 'C-inband', 26, 40, 1, 'yes'],
    ['R03', 'C-inband', 21, 50, 1, 'yes'],
    ['R04', 'C-inband', 30, 20, 1, 'yes'],
  ];
  const t = h.ctx.obReviewTally_(ws, key);
  const c = t.byStratum['C-inband'];
  assert.equal(c.n, 4);
  assert.equal(c.labels.voicemail, 1);
  assert.equal(c.labels.human, 1, 'case is normalised');
  assert.equal(c.unlabelled, 1);
  assert.equal(t.unlabelled, 1);
  assert.equal(t.unrecognised.join(','), 'R04=banana');
  assert.equal(c.labels.banana, undefined, 'an invented label joins no tally');
  assert.equal(t.labelled, 2, 'only recognised, non-blank labels count as labelled');
});

test('tally: a worksheet token with no key row is reported, not silently dropped', function () {
  const ws = [h.ctx.OB_REVIEW_WS_HEADER_].concat(['R01', 'R99'].map(function (tok) {
    const row = h.ctx.OB_REVIEW_WS_HEADER_.map(function () { return ''; });
    row[0] = tok;
    row[h.ctx.OB_REVIEW_LABEL_COL_ - 1] = 'voicemail';
    return row;
  }));
  const key = [h.ctx.OB_REVIEW_KEY_HEADER_, ['R01', 'C-inband', 31, 35, 1, 'yes']];
  const t = h.ctx.obReviewTally_(ws, key);
  assert.equal(t.tokensMissingKey.join(','), 'R99');
  assert.equal(t.byStratum['C-inband'].n, 1);
});

// ── Talk-time comparison (owner labels, 2026-09-23) ──────────────────────
// Ring could not split machines from people; talk is the other stored
// duration. These pin the tally's duration capture and the window search.

function wsRows_(pairs) {
  return [h.ctx.OB_REVIEW_WS_HEADER_].concat(pairs.map(function (pair) {
    const row = h.ctx.OB_REVIEW_WS_HEADER_.map(function () { return ''; });
    row[0] = pair[0];
    row[h.ctx.OB_REVIEW_LABEL_COL_ - 1] = pair[1];
    return row;
  }));
}

test('tally: durations are collected by LABEL, connected rows only, located by HEADER', function () {
  const ws = wsRows_([['R01', 'voicemail'], ['R02', 'human'], ['R03', 'ivr'], ['R04', 'human'],
                      ['R05', '']]);
  const key = [
    h.ctx.OB_REVIEW_KEY_HEADER_,
    ['R01', 'C-inband', 31, 35, 1, 'yes'],
    ['R02', 'A-instant', 0, 140, 1, 'yes'],
    ['R03', 'A-instant', 1, 12, 1, 'yes'],
    ['R04', 'E-unconnected', 30, 0, 1, 'no'],   // unconnected: no talk by definition
    ['R05', 'C-inband', 25, 40, 1, 'yes'],      // blank label: never compared
  ];
  const t = h.ctx.obReviewTally_(ws, key);
  assert.equal(t.byLabel.voicemail.talk.join(','), '35');
  assert.equal(t.byLabel.voicemail.ring.join(','), '31');
  assert.equal(t.byLabel.human.talk.join(','), '140',
    'the unconnected human row must not pad the comparison with a zero');
  assert.equal(t.byLabel.ivr.talk.join(','), '12');
  // A key whose columns are in a different order still reads the right ones.
  // (Talk deliberately NOT at its default index 3 -- a fixture that kept it
  // there could not tell a header lookup from a hard-coded position.)
  const reordered = [['Token', 'Stratum', 'Talk (s)', 'Connected', 'Ring (s)'],
                     ['R01', 'C-inband', 77, 'yes', 31]];
  const t2 = h.ctx.obReviewTally_(wsRows_([['R01', 'voicemail']]), reordered);
  assert.equal(t2.byLabel.voicemail.talk.join(','), '77');
  // A key with no duration columns still scores; it just compares nothing.
  const bare = h.ctx.obReviewTally_(wsRows_([['R01', 'voicemail']]), [['Token', 'Stratum'],
    ['R01', 'C-inband']]);
  assert.equal(bare.labelled, 1);
  assert.equal(Object.keys(bare.byLabel).length, 0);
});

test('talk: a real message-length window is found and reported as SEPARATING', function () {
  const cmp = h.ctx.obReviewTalkComparison_({
    human: { talk: [2, 3, 4, 5, 90, 120, 150, 200], ring: [] },
    voicemail: { talk: [20, 22, 25, 28, 30, 33, 35], ring: [] },
    ivr: { talk: [40], ring: [] },
  });
  const sep = cmp.separation;
  assert.equal(sep.separates, true);
  assert.equal(sep.best.lo, 20);
  assert.equal(sep.best.hi, 40);
  assert.equal(sep.best.balancedAccuracy, 1);
  assert.equal(sep.machineN, 8, 'ivr counts as NOT reached, beside voicemail');
  assert.match(sep.reason, /OPTIMISTIC/, 'a pass must still say it is in-sample');
});

test('talk: overlapping durations are reported as NOT separating', function () {
  const same = [5, 15, 25, 35, 45, 60, 90, 120, 18, 40];
  const cmp = h.ctx.obReviewTalkComparison_({
    human: { talk: same.slice(), ring: [] },
    voicemail: { talk: same.map(function (x) { return x + 1; }), ring: [] },
  });
  assert.equal(cmp.separation.separates, false);
  assert.ok(cmp.separation.best.balancedAccuracy < h.ctx.OB_REVIEW_TALK_SEPARATES_BA_);
  assert.match(cmp.separation.reason, /DOES NOT SEPARATE/);
  assert.equal(cmp.byLabel.human.talk.median, 35);
});

test('talk: too few rows in either class is skipped, never a verdict', function () {
  const cmp = h.ctx.obReviewTalkComparison_({
    human: { talk: [10, 20, 30], ring: [] },
    voicemail: { talk: [25, 26, 27, 28, 29, 30, 31, 32, 33], ring: [] },
  });
  assert.equal(cmp.separation.separates, null);
  assert.equal(cmp.separation.best, null);
  assert.match(cmp.separation.reason, /have 3 \/ 9/);
  assert.equal(h.ctx.obReviewTalkComparison_(undefined).separation.separates, null);
});

test('rows-to-decide: the owner\'s 13/20 is NOT settleable by listening', function () {
  // The live 2026-09-23 run: 65% in C. "Label more" was the only advice, and
  // it would have taken ~350 rows.
  const need = h.ctx.obReviewRowsToDecide_(0.65);
  assert.ok(need > h.ctx.OB_REVIEW_MAX_N_ && need < 500, 'got ' + need);
  // A share BETWEEN the bars never clears either, however much is labelled.
  assert.equal(h.ctx.obReviewRowsToDecide_(0.55), null);
  // A clear share is settled quickly.
  assert.ok(h.ctx.obReviewRowsToDecide_(0.8) <= h.ctx.OB_REVIEW_MAX_N_);
  assert.equal(h.ctx.obReviewRowsToDecide_('x'), null);
});

test('verdict: an inconclusive C says whether MORE LISTENING can settle it', function () {
  const stuck = h.ctx.obReviewVerdict_(cTally_(13, 7));
  assert.equal(stuck.verdict, 'inconclusive');
  assert.equal(stuck.c.settleableByListening, false);
  assert.match(stuck.reason, /MORE LISTENING WILL NOT SETTLE IT/);
  assert.match(stuck.reason, /about 7 in 10 in-band calls/);
  assert.doesNotMatch(stuck.reason, /so label more/);
  const between = h.ctx.obReviewVerdict_(cTally_(11, 9));
  assert.match(between.reason, /at NO sample size/);
  // A clear share at small n still gets "label more", with the number.
  const early = h.ctx.obReviewVerdict_(cTally_(8, 2));
  assert.equal(early.verdict, 'inconclusive');
  assert.equal(early.c.settleableByListening, true);
  assert.match(early.reason, /about \d+ labelled stratum-C rows would settle it/);
});

test('scorer: returns the per-band findings and the talk comparison (source pin)', function () {
  const fn = OB_SRC.slice(OB_SRC.indexOf('function scoreOutboundReviewSample'));
  // These were computed by the verdict and then dropped before the return.
  ['byBand: verdict.byBand', 'recallCeiling: verdict.recallCeiling',
   'shoulder: verdict.shoulder', 'talkSeparation: talk.separation',
   'obReviewTalkComparison_(tally.byLabel)'].forEach(function (needle) {
    assert.ok(fn.indexOf(needle) > 0, 'scorer must carry ' + needle);
  });
});

// Builds a tally literal for the verdict rule.
function cTally_(voicemail, human, controls) {
  const by = { 'C-inband': { n: voicemail + human, unlabelled: 0,
                             labels: { voicemail: voicemail, human: human } } };
  Object.keys(controls || {}).forEach(function (k) { by[k] = controls[k]; });
  return { byStratum: by, unlabelled: 0, unrecognised: [], tokensMissingKey: [],
           totalRows: voicemail + human, labelled: voicemail + human };
}

test('verdict: VALIDATED needs the lower bound clear, not just the point estimate', function () {
  // 14/20 = 70% — but the interval reaches down toward the coin flip, which
  // is precisely the call this audit exists to make, so it must NOT validate.
  const weak = h.ctx.obReviewVerdict_(cTally_(14, 6));
  assert.equal(weak.verdict, 'inconclusive', 'a 70% point estimate at n=20 is not a validation');
  assert.match(weak.reason, /interval spans|covers both/);
  // 19/20 clears it.
  const strong = h.ctx.obReviewVerdict_(cTally_(19, 1));
  assert.equal(strong.verdict, 'validated');
  assert.match(strong.reason, /EXCLUDE the instant population/,
    'a validation must carry the #65 obligation with it');
});

test('verdict: REFUTED when the upper bound is under the coin flip', function () {
  const v = h.ctx.obReviewVerdict_(cTally_(2, 18));
  assert.equal(v.verdict, 'refuted');
  assert.match(v.reason, /RELABEL/, 'and it names the alternative rather than just saying no');
  assert.match(v.reason, /do not set OUTBOUND_VM_RING_SEC/i);
});

test('verdict: too few labelled rows is INCONCLUSIVE, never a guess', function () {
  const v = h.ctx.obReviewVerdict_(cTally_(4, 1));
  assert.equal(v.verdict, 'inconclusive');
  assert.match(v.reason, /only 5 stratum-C rows labelled/);
  const none = h.ctx.obReviewVerdict_({ byStratum: {} });
  assert.equal(none.verdict, 'inconclusive');
  assert.match(none.reason, /no stratum-C rows/);
});

test('verdict: a FAILED CONTROL downgrades a validation — the data is in question', function () {
  // E is the only real control left: a NOT-connected row carrying a real
  // conversation means the stored `connected` flag is wrong, which would
  // invalidate everything else.
  const v = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'E-unconnected': { n: 6, unlabelled: 0, labels: { human: 5, 'no-answer': 1 } },
  }));
  assert.equal(v.verdict, 'inconclusive',
    'a broken connected flag must not be outvoted by stratum C');
  assert.match(v.reason, /CONTROL/);
  assert.ok(v.notes.some(function (n) { return /connected. flag is wrong/.test(n); }));
  // A control that behaves leaves the validation standing.
  const ok = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'E-unconnected': { n: 6, unlabelled: 0, labels: { 'no-answer': 6 } },
  }));
  assert.equal(ok.verdict, 'validated');
  assert.equal(ok.notes.length, 0);
});

test('verdict: voicemail in the FAST bands is a RECALL finding, not a control failure', function () {
  // The call that forced this: 1783984138413 rang 8s and was voicemail (agent
  // left a message, then a silent line for ~2 min). A fast ring does not mean
  // a person answered, so a voicemail-heavy 0-11s band says the ring cannot
  // SEE that population -- it does not say stratum C is untrustworthy.
  const v = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'A-instant': { n: 8, unlabelled: 0, labels: { human: 5, voicemail: 3 } },
    'B-human': { n: 5, unlabelled: 0, labels: { human: 3, voicemail: 2 } },
  }));
  assert.equal(v.verdict, 'validated',
    'precision in C is unaffected by voicemail the threshold never claims');
  assert.ok(v.recallCeiling, 'the recall ceiling must be quantified');
  assert.equal(v.recallCeiling.n, 13);
  assert.equal(v.recallCeiling.voicemail, 5);
  assert.ok(v.notes.some(function (n) { return /THE RING CANNOT SEE IT/.test(n); }));
  assert.ok(v.notes.some(function (n) { return /reached. stays OVER-COUNTED/.test(n); }),
    'and it must name the consequence for the number managers act on');
  assert.ok(v.notes.some(function (n) { return /do not enable .strict./i.test(n); }));
  // Clean fast bands say nothing.
  const clean = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'A-instant': { n: 8, unlabelled: 0, labels: { human: 8 } },
    'B-human': { n: 5, unlabelled: 0, labels: { human: 5 } },
  }));
  assert.equal(clean.verdict, 'validated');
  assert.equal(clean.notes.length, 0);
  assert.equal(clean.recallCeiling.share, 0);
});

test('verdict: PARTIAL labelling still yields the findings it has earned', function () {
  // The defect this pin exists for: the findings used to sit AFTER the
  // stratum-C guards, so labelling the fast bands and not C returned an
  // empty result and the listening effort was wasted. Found on the owner's
  // first live run, where every row was still blank.
  const partial = {
    byStratum: {
      'C-inband': { n: 20, unlabelled: 20, labels: {} },          // none labelled yet
      'A-instant': { n: 8, unlabelled: 0, labels: { human: 5, voicemail: 3 } },
      'B-human': { n: 5, unlabelled: 0, labels: { human: 3, voicemail: 2 } },
      'B2-shoulder': { n: 12, unlabelled: 0, labels: { voicemail: 7, human: 5 } },
      'E-unconnected': { n: 4, unlabelled: 0, labels: { 'no-answer': 4 } },
    },
    unlabelled: 20, unrecognised: [], tokensMissingKey: [], totalRows: 49, labelled: 29,
  };
  const v = h.ctx.obReviewVerdict_(partial);
  assert.equal(v.verdict, 'inconclusive', 'no C rows means no verdict, which is correct');
  assert.match(v.reason, /only 0 stratum-C rows labelled/);
  assert.match(v.reason, /stand on their own strata/,
    'and the reason must point at the findings rather than reading as "nothing to report"');
  // ...but every finding that does not depend on C must be present.
  assert.ok(v.recallCeiling, 'the recall ceiling stands on A+B alone');
  assert.equal(v.recallCeiling.n, 13);
  assert.equal(v.recallCeiling.voicemail, 5);
  assert.ok(v.shoulder, 'the shoulder stands on B2 alone');
  assert.equal(v.shoulder.n, 12);
  assert.ok(v.controls['E-unconnected'], 'and the control was still checked');
  assert.ok(v.notes.some(function (n) { return /THE RING CANNOT SEE IT/.test(n); }));
  assert.ok(v.notes.some(function (n) { return /BAND STARTS TOO HIGH/.test(n); }));
});

test('verdict: an ENTIRELY blank sheet reports nothing, and says so plainly', function () {
  // The owner's first run: 54 rows, 0 labelled. Must not invent findings.
  const blank = {
    byStratum: {
      'C-inband': { n: 20, unlabelled: 20, labels: {} },
      'A-instant': { n: 8, unlabelled: 8, labels: {} },
      'B2-shoulder': { n: 12, unlabelled: 12, labels: {} },
    },
    unlabelled: 40, unrecognised: [], tokensMissingKey: [], totalRows: 40, labelled: 0,
  };
  const v = h.ctx.obReviewVerdict_(blank);
  assert.equal(v.verdict, 'inconclusive');
  assert.equal(v.recallCeiling, null, 'no labels, no recall claim');
  assert.equal(v.shoulder, null, 'no labels, no shoulder claim');
  assert.equal(v.notes.length, 0, 'and no notes invented from nothing');
  assert.ok(!/stand on their own strata/.test(v.reason),
    'nor a pointer to findings that do not exist');
});

test('verdict: an IVR in a fast band counts toward the RECALL ceiling', function () {
  // From the first live labelling round: 2 of 12 rows came back `ivr`, which
  // a voicemail-only measure treats as neither hit nor miss. An auto-attendant
  // is just as invisible to a ring threshold and just as much a non-reach, so
  // the ceiling is measured on NOT-REACHED (voicemail + ivr).
  const v = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'A-instant': { n: 8, unlabelled: 0, labels: { human: 5, ivr: 3 } },
    'B-human': { n: 5, unlabelled: 0, labels: { human: 4, voicemail: 1 } },
  }));
  assert.ok(v.recallCeiling);
  assert.equal(v.recallCeiling.n, 13);
  assert.equal(v.recallCeiling.notReached, 4, '3 ivr + 1 voicemail');
  assert.equal(v.recallCeiling.voicemail, 1, 'and voicemail is still broken out');
  assert.ok(v.notes.some(function (n) { return /1 voicemail, 3 IVR/.test(n); }),
    'the note must show the split, or an IVR-heavy result reads as voicemail');
  // Both measures appear per band.
  assert.equal(v.byBand['A-instant'].notReachedShare, 0.375);
  assert.equal(v.byBand['A-instant'].voicemailShare, 0);
});

test('verdict: no-answer and unclear are NOT folded into not-reached', function () {
  // Folding them in would bias the measure: on a connected row `no-answer`
  // means the listener heard no answer at all (a labelling problem), and
  // `unclear` is an honest abstention.
  const v = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'A-instant': { n: 8, unlabelled: 0, labels: { human: 4, 'no-answer': 2, unclear: 2 } },
  }));
  assert.equal(v.byBand['A-instant'].notReachedShare, 0,
    'neither label may count as a miss');
  assert.equal(v.recallCeiling.notReached, 0);
  assert.equal(v.notes.length, 0, 'and nothing is flagged from abstentions');
});

test('verdict: too few fast-band rows says nothing about recall', function () {
  const v = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'A-instant': { n: 2, unlabelled: 0, labels: { voicemail: 2 } },
  }));
  assert.equal(v.recallCeiling, null,
    '2 rows cannot carry a claim about a population');
  assert.equal(v.notes.length, 0);
});

test('review: the connected ring bands TILE 0..inf with no gap', function () {
  // The defect this pin exists for: B was 2-11 and C was 20-32, so ring 12-19
  // belonged to NO stratum -- and the first two labelled voicemails the owner
  // produced rang at 18 s and 22 s. One of them could never have been drawn,
  // in exactly the region where the band's left edge is in question.
  const bands = h.ctx.OB_REVIEW_STRATA_
    .filter(function (st) { return st.ring; })
    .map(function (st) { return { id: st.id, lo: st.ring[0], hi: st.ring[1] }; })
    .sort(function (a, b) { return a.lo - b.lo; });
  assert.ok(bands.length >= 4, 'the connected strata must declare ring ranges');
  assert.equal(bands[0].lo, 0, 'the first band must start at 0');
  assert.equal(bands[bands.length - 1].hi, null, 'the last band must be open-ended');
  for (let i = 1; i < bands.length; i++) {
    assert.equal(bands[i].lo, bands[i - 1].hi + 1,
      'gap or overlap between ' + bands[i - 1].id + ' (..' + bands[i - 1].hi + ') and '
      + bands[i].id + ' (' + bands[i].lo + '..)');
  }
  // Every second 0..60 is claimed exactly once.
  for (let sec = 0; sec <= 60; sec++) {
    const hits = bands.filter(function (b) {
      return sec >= b.lo && (b.hi === null || sec <= b.hi);
    });
    assert.equal(hits.length, 1, 'ring ' + sec + 's is claimed by ' + hits.length + ' strata');
  }
});

test('review: each stratum SQL matches its declared ring range', function () {
  // The range is what the gap test reasons about; the SQL is what actually
  // runs. A drift between them would make the partition pin vacuous.
  h.ctx.OB_REVIEW_STRATA_.forEach(function (st) {
    if (!st.ring) { assert.match(st.sql, /^NOT connected$/); return; }
    const lo = st.ring[0], hi = st.ring[1];
    if (hi === null) {
      assert.ok(st.sql.indexOf('ring_seconds >= ' + lo) >= 0,
        st.id + ' sql must say >= ' + lo + ', got: ' + st.sql);
    } else if (lo === 0) {
      assert.ok(st.sql.indexOf('ring_seconds <= ' + hi) >= 0,
        st.id + ' sql must say <= ' + hi + ', got: ' + st.sql);
    } else {
      assert.ok(st.sql.indexOf('BETWEEN ' + lo + ' AND ' + hi) >= 0,
        st.id + ' sql must say BETWEEN ' + lo + ' AND ' + hi + ', got: ' + st.sql);
    }
  });
});

test('review: the worksheet states the TERMINAL-OUTCOME convention', function () {
  // Data-quality rule, not decoration: one live row hit a screening prompt,
  // went unanswered, then took a voicemail -- all on one leg. Without the
  // convention two listeners label that differently and the tally moves. It
  // lives on the sheet because that is where someone labelling row 34 looks.
  assert.match(OB_SRC, /LABEL THE TERMINAL OUTCOME/,
    'the instruction must reach the worksheet');
  assert.match(OB_SRC, /Reaching voicemail and NOT leaving a message is still/,
    'and resolve the no-message case, which a listener will hit');
  assert.match(OB_SRC, /Use "ivr" only when the call ENDED at a menu/,
    'and bound `ivr` to a terminal outcome');
});

test('review: the two REAL labelled voicemails each land in a stratum', function () {
  // Ground truth, 2026-09-21, same agent two minutes apart, both confirmed
  // voicemail-with-message from the recordings. Derived from the raw CDR:
  // ring = CONNECTED - START on the external Outgoing leg.
  const real = [
    { call: '1783984138942', ring: 22, talk: 73, expect: 'C-inband' },
    { call: '1783984138898', ring: 18, talk: 30, expect: 'B2-shoulder' },
  ];
  real.forEach(function (r) {
    const owners = h.ctx.OB_REVIEW_STRATA_.filter(function (st) {
      return st.ring && r.ring >= st.ring[0] && (st.ring[1] === null || r.ring <= st.ring[1]);
    });
    assert.equal(owners.length, 1,
      'call ' + r.call + ' (ring ' + r.ring + 's) must be sampleable, got ' + owners.length);
    assert.equal(owners[0].id, r.expect,
      'call ' + r.call + ' belongs in ' + r.expect + ', got ' + owners[0].id);
  });
});

test('review: a voicemail-heavy shoulder is REPORTED, and does not downgrade C', function () {
  // The shoulder answers a different question from the controls -- where the
  // band's edge belongs, not whether the strata are trustworthy -- so it must
  // not turn a validated C into inconclusive.
  const v = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'B2-shoulder': { n: 12, unlabelled: 0, labels: { voicemail: 7, human: 5 } },
  }));
  assert.equal(v.verdict, 'validated', 'the shoulder is a finding, not a control failure');
  assert.ok(v.shoulder && v.shoulder.n === 12);
  assert.ok(v.notes.some(function (n) { return /BAND STARTS TOO HIGH/.test(n); }),
    'and it must say the left edge is missing calls');
  // A quiet shoulder says nothing.
  const quiet = h.ctx.obReviewVerdict_(cTally_(19, 1, {
    'B2-shoulder': { n: 12, unlabelled: 0, labels: { human: 11, voicemail: 1 } },
  }));
  assert.equal(quiet.verdict, 'validated');
  assert.equal(quiet.notes.length, 0);
});

test('review: stratum C carries the listening budget', function () {
  const strata = h.ctx.OB_REVIEW_STRATA_;
  const byId = {};
  strata.forEach(function (st) { byId[st.id] = st.want; });
  assert.ok(byId['C-inband'] >= 20, 'C decides, so it gets the most, got ' + byId['C-inband']);
  strata.forEach(function (st) {
    if (st.id === 'C-inband') return;
    assert.ok(st.want < byId['C-inband'],
      st.id + ' must not be sampled as heavily as C, which carries the main decision');
    assert.ok(st.want >= 3, st.id + ' still needs enough rows to sanity-check');
  });
  // B2 decides the band's LEFT EDGE, so it outranks the pure controls.
  ['A-instant', 'B-human', 'D-above', 'E-unconnected'].forEach(function (id) {
    assert.ok(byId['B2-shoulder'] > byId[id],
      'B2 answers a question and must be sampled above the ' + id + ' control');
  });
});

// ── The multi-modal band detector ──────────────────────────────────────────

// The LIVE 2026-09-18 shape, from the numbers the run recorded (Step 1
// RESULTS in docs/outbound-callback-dept-plan.md): bumps at 21s (2,077),
// 26-27s (927 / 1,010) and 30-31s (1,784 / 3,022) over a ~330 baseline, with
// 40.6% of connects at a 0s ring. This is the distribution the single-peak
// detector refused at 7.7% against the 8% floor, so it is the fixture that
// decides whether the band fallback was worth building.
function liveMultiModal_() {
  const m = {};
  m[0] = 25000;                                   // the #65 instant population
  [3000, 2400, 1900, 1500, 1200, 1000, 850, 700, 600, 520, 460].forEach(function (n, i) {
    m[i + 1] = n;                                 // the human cluster, decaying
  });
  for (let i = 12; i <= 19; i++) m[i] = 350;       // the trough between the two populations
  const band = { 20: 400, 21: 2077, 22: 500, 23: 400, 24: 380, 25: 600, 26: 927,
                 27: 1010, 28: 700, 29: 800, 30: 1784, 31: 3022, 32: 900 };
  Object.keys(band).forEach(function (k) { m[k] = band[k]; });
  for (let i = 33; i <= 60; i++) m[i] = 300;       // the long tail
  return m;
}

test('probe/band: the LIVE multi-modal shape is refused by the peak test and found by the band', function () {
  const m = liveMultiModal_();
  const rows = hist_(m), tot = total_(m);

  // First, the premise: the single-peak detector still refuses it, for one of
  // the two reasons the band fallback is gated on. If this ever stops being
  // true the fallback is dead code and this test says so.
  const sp = h.ctx.obProbeRingSpike_(rows, tot);
  assert.equal(sp.spike, false, 'the live shape must still defeat the one-peak test');
  assert.ok(sp.reason === 'spike-too-small' || sp.reason === 'too-wide',
    'and it must fail for a reason a band can legitimately explain, got ' + sp.reason);

  const b = JSON.parse(JSON.stringify(h.ctx.obProbeRingBand_(rows, tot)));
  assert.equal(b.band, true, 'the band detector must find what the peak test could not');
  assert.equal(b.reason, 'ok');
  // The band must span the bumps, not sit on one of them.
  assert.ok(b.leftSec <= 21 && b.rightSec >= 31,
    'the band must cover the 21s and 31s bumps, got ' + b.leftSec + '-' + b.rightSec);
  assert.ok(b.peaks.length >= 3, 'the multi-modal structure is reported, got ' + b.peaks.length);
  // The parameters follow the same contract as the spike path.
  assert.equal(b.suggestedVmRingSec, b.leftSec, 'the threshold is the LEFT edge');
  assert.equal(b.suggestedToleranceSec, Math.ceil((b.rightSec - b.leftSec) / 2));
  // And the number the whole fallback exists to surface.
  assert.ok(b.purity > 0.55 && b.purity < 0.95,
    'the live band is impure but usable; a purity of 1 would mean the baseline vanished, got ' + b.purity);
  assert.equal(b.bandCount, b.baselineCount + b.excessCount,
    'the mass decomposition must add up, or the disclosed ceiling is wrong');
});

test('probe/band: REFUSES a band that is mostly baseline (band-impure)', function () {
  // A broad gentle bulge: elevated enough to be found (1.8x baseline, so the
  // edges survive the trim) and wide enough to clear the share gates, but its
  // mass is mostly the baseline traffic running underneath it. A threshold
  // here would flag ~56% humans. This is the gate no earlier test looked at.
  const m = { 0: 8000 };
  for (let i = 1; i <= 11; i++) m[i] = 1200;
  for (let i = 12; i <= 19; i++) m[i] = 1000;
  for (let i = 20; i <= 35; i++) m[i] = 1800;      // 1.8x baseline -> purity 0.44
  for (let i = 36; i <= 60; i++) m[i] = 1000;
  const b = h.ctx.obProbeRingBand_(hist_(m), total_(m));
  assert.equal(b.baseline, 1000, 'fixture must pin the baseline the purity is measured against');
  assert.ok(b.bandShare >= 0.12 && b.excessShare >= 0.06,
    'the fixture must REACH the purity gate rather than trip an earlier one');
  assert.equal(b.band, false);
  assert.equal(b.reason, 'band-impure');
  assert.equal(b.suggestedVmRingSec, null, 'no number is offered on a refusal');
  assert.match(h.ctx.obProbeBandHint_(b), /precision ceiling|took a while/i);
});

test('probe/band: REFUSES the upper tail of the human cluster (no-trough)', function () {
  // Elevated AND pure enough to pass every mass gate, but the three seconds
  // immediately below it are nearly as busy -- the signature of people
  // answering slowly, not of a distinct voicemail population. This is the
  // gate that carries the weight now that the scan objective is known not to
  // steer away from the human cluster on its own.
  const m = { 0: 3000 };
  for (let i = 1; i <= 11; i++) m[i] = 1500;       // the human cluster
  for (let i = 12; i <= 17; i++) m[i] = 200;
  for (let i = 18; i <= 19; i++) m[i] = 900;       // the shoulder, nearly as busy as the band
  for (let i = 20; i <= 35; i++) m[i] = 1000;
  for (let i = 36; i <= 60; i++) m[i] = 200;
  const b = h.ctx.obProbeRingBand_(hist_(m), total_(m));
  assert.equal(b.leftSec, 20, 'the scan must find the bulge before the gate can refuse it');
  assert.ok(b.purity >= 0.55, 'the fixture must PASS purity so the shoulder gate is what fires');
  assert.equal(b.band, false);
  assert.equal(b.reason, 'no-trough');
  assert.ok(b.shoulderRatio > 0.6, 'and it must be refused on the measured shoulder');
  assert.equal(b.suggestedVmRingSec, null);
  assert.match(h.ctx.obProbeBandHint_(b), /upper tail of people/i);
});

test('probe/band: REFUSES a sample too small, before looking at shape', function () {
  const m = { 1: 20, 2: 15, 21: 10, 26: 12, 31: 14 };
  assert.ok(total_(m) < 200);
  const b = h.ctx.obProbeRingBand_(hist_(m), total_(m));
  assert.equal(b.band, false);
  assert.equal(b.reason, 'too-few-rows');
  assert.match(h.ctx.obProbeBandHint_(b), /widen OUTBOUND_PROBE_FROM/);
});

test('probe/band: the FLOOR is what keeps the scan off the human cluster', function () {
  // At fixed window width, maximising mass-above-baseline and maximising mass
  // pick the same window -- the subtracted term is constant -- so the scan
  // objective cannot be what avoids the human cluster. The floor is. Here the
  // busiest 16s window by far starts at 1s; the band must not be reported
  // there however much mass sits in it.
  const m = { 0: 4000 };
  for (let i = 1; i <= 16; i++) m[i] = 5000;        // the heaviest window in the histogram
  for (let i = 17; i <= 60; i++) m[i] = 150;
  const b = h.ctx.obProbeRingBand_(hist_(m), total_(m));
  assert.ok(b.leftSec === null || b.leftSec >= 12,
    'no band may be reported below OB_PROBE_VM_FLOOR_SEC_, got ' + b.leftSec);
  assert.equal(b.band, false, 'and a histogram with nothing above the floor yields no band');
});

test('probe/band: a band is never offered where the peak test already passed', function () {
  // Behaviour preservation. The probe consults the band ONLY for the two
  // multi-modal refusals; a clean bimodal shape must keep taking the peak
  // path, whose narrower band implies the better precision.
  const src = OB_SRC;
  const m = src.match(/var BAND_ELIGIBLE_ = \{([^}]*)\}/);
  assert.ok(m, 'the eligibility map must exist -- it is what keeps the peak path unchanged');
  const keys = m[1].match(/'[a-z-]+'/g) || [];
  assert.deepEqual(keys.sort(), ["'spike-too-small'", "'too-wide'"],
    'only the two multi-modal refusals may fall through to the band');
  assert.match(src, /var band = \(!spike\.spike && BAND_ELIGIBLE_\[spike\.reason\]\)/,
    'and the fallback must be gated on a REFUSED spike, never run alongside a passing one');
});

// ── The pure talk-trough detector ──────────────────────────────────────────

test('probe/trough: a real dip between hangups and conversations is measured', function () {
  // 5s buckets, DENSE: a hangup cluster at 0-5s, a dip at 15s, conversations
  // peaking at 60s.
  const m = { 0: 300, 5: 200, 10: 80, 15: 20, 20: 90, 25: 140, 30: 200, 35: 240,
              40: 270, 45: 300, 50: 380, 55: 440, 60: 500, 65: 380, 70: 300 };
  const t = h.ctx.obProbeTalkTrough_(hist_(m), total_(m));
  assert.equal(t.trough, true);
  assert.equal(t.troughSec, 15);
  assert.equal(t.suggestedMinTalkSec, 15);
  assert.equal(t.suggestedIsMeasured, true);
});

test('probe/trough: NO dip falls back to the candidate and says it is unmeasured', function () {
  // Monotonically decreasing, DENSE: nothing separates short from long. (The
  // fixture was sparse when the mode gate caught this case first; with the
  // two-hump search it has to be dense, or the empty-bucket guard would be
  // what refuses and this would stop testing monotonicity.)
  const m = { 0: 500, 5: 400, 10: 300, 15: 200, 20: 150, 25: 120, 30: 100,
              35: 80, 40: 60, 45: 50, 50: 40, 55: 30, 60: 20 };
  const t = h.ctx.obProbeTalkTrough_(hist_(m), total_(m));
  assert.equal(t.trough, false);
  assert.equal(t.reason, 'unimodal');
  assert.equal(t.suggestedMinTalkSec, 10, 'the plan\'s candidate');
  assert.equal(t.suggestedIsMeasured, false,
    'the caption must be able to say this number was NOT measured');
});

test('probe/trough: a SINGLE hump has no boundary to name', function () {
  // Rise then fall. Every bucket has a taller neighbour on ONE side only, so
  // there is no split with hump on both — the case a below-the-mode search
  // could not distinguish from a real two-hump distribution.
  const m = { 0: 100, 5: 300, 10: 700, 15: 900, 20: 700, 25: 300, 30: 100 };
  const t = h.ctx.obProbeTalkTrough_(hist_(m), total_(m));
  assert.equal(t.trough, false);
  assert.equal(t.reason, 'unimodal');
  assert.equal(t.suggestedIsMeasured, false);
});

test('probe/trough: the LIVE 2026-09-15 histogram — the trough ABOVE the mode', function () {
  // The regression that motivated the two-hump search. The real distribution
  // peaks at the 5s bucket and dips at 20s, with a SECOND hump at 35-40s
  // (where a voicemail greeting + message lands). Searching only below the
  // mode returned 'mode-at-floor' — a wrong answer dressed as a refusal.
  const m = { 0: 2014, 5: 4985, 10: 2713, 15: 2195, 20: 1659, 25: 2418, 30: 3332,
              35: 3847, 40: 3485, 45: 2840, 50: 2451, 55: 2035, 60: 1735, 65: 1552,
              70: 1377, 75: 1083, 80: 923, 85: 849, 90: 745, 95: 700, 100: 624 };
  const t = h.ctx.obProbeTalkTrough_(hist_(m), total_(m));
  assert.equal(t.trough, true);
  assert.equal(t.modeSec, 5, 'the mode is the LOW cluster here');
  assert.equal(t.troughSec, 20, 'the boundary sits ABOVE the mode');
  assert.equal(t.leftPeakSec, 5);
  assert.equal(t.rightPeakSec, 35, 'the second hump the trough separates');
  assert.equal(t.suggestedMinTalkSec, 20);
  assert.equal(t.suggestedIsMeasured, true);
});

test('probe/trough: a SHALLOW dip is not a boundary', function () {
  const m = { 0: 300, 5: 260, 10: 240, 15: 250, 20: 280, 25: 320, 30: 400,
              35: 430, 40: 460, 45: 480, 50: 490, 55: 495, 60: 500 };
  const t = h.ctx.obProbeTalkTrough_(hist_(m), total_(m));
  assert.equal(t.trough, false);
  assert.equal(t.reason, 'shallow');
  assert.equal(t.suggestedIsMeasured, false);
});

test('probe/trough: an EMPTY bucket is absence of data, not the perfect trough', function () {
  // Sparse data dips to zero between samples. A zero is arithmetically the
  // deepest trough there can be, so without this guard the detector is most
  // confident exactly where the histogram is least trustworthy.
  const m = { 0: 400, 5: 300, 10: 0, 15: 0, 20: 120, 25: 200, 30: 300, 35: 400, 40: 500 };
  const t = h.ctx.obProbeTalkTrough_(hist_(m), total_(m));
  assert.equal(t.trough, false);
  assert.equal(t.reason, 'sparse');
  assert.equal(t.suggestedIsMeasured, false);
});

test('probe/trough: too few rows refuses like the spike gate', function () {
  const m = { 0: 30, 15: 5, 60: 40 };
  const t = h.ctx.obProbeTalkTrough_(hist_(m), total_(m));
  assert.equal(t.trough, false);
  assert.equal(t.reason, 'too-few-rows');
});

// ── The probe end to end ───────────────────────────────────────────────────

function probeConn_(json1, json2) {
  const conn = {
    prepared: [], closed: false,
    prepareStatement: function (s) {
      const ps = { _p: {}, sql: s,
        setString: function (i, v) { ps._p[i] = v; },
        setInt: function (i, v) { ps._p[i] = v; } };
      ps.executeQuery = function () {
        conn.prepared.push({ sql: s, p: ps._p });
        const j = /'quadrants'/.test(s) ? json2 : json1;
        let n = 0;
        return { next: function () { return n++ === 0; },
                 getString: function () { return j; }, close: function () {} };
      };
      ps.close = function () {};
      return ps;
    },
    close: function () { conn.closed = true; },
  };
  return conn;
}

const PROBE_BIMODAL_ = bimodal_(3);
function probeJson1_(over) {
  const m = PROBE_BIMODAL_;
  return JSON.stringify(Object.assign({
    connTotal: 900, conn1: total_(m), conn1RingNull: 12, conn1RingOver: 4,
    ringHist: hist_(m), ringHistAll: hist_(m),
    talkTotal: 700, talkOver: 30,
    talkHist: hist_({ 0: 300, 5: 200, 10: 80, 15: 20, 20: 90, 25: 140, 30: 200,
                      35: 240, 40: 270, 45: 300, 50: 380, 55: 440, 60: 500 }),
    repeatGroups: 88, repeatRingHist: hist_({ 24: 3, 25: 60, 26: 5, 31: 2 }),
    repeatRingHistNoInstant: hist_({ 24: 3, 25: 60, 26: 5, 31: 2 }),
  }, over || {}));
}
const PROBE_JSON2_ = JSON.stringify({
  quadrants: { total: 800, bandLongTalk: 40, bandShortTalk: 260,
               outLongTalk: 420, outShortTalk: 80, atOrAboveThreshold: 330 },
  attempts: [{ attempts: 1, n: 600, inBand: 180 }, { attempts: 2, n: 150, inBand: 70 },
             { attempts: 3, n: 90, inBand: 60 }],
});

function installProbe_(conn) {
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  h.state.props = { OUTBOUND_PROBE_FROM: '2026-08-01', OUTBOUND_PROBE_TO: '2026-08-28' };
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
}

test('probe: a clean bimodal run reports MEASURED parameters and sets nothing', function () {
  const conn = probeConn_(probeJson1_(), PROBE_JSON2_);
  installProbe_(conn);
  const out = JSON.parse(JSON.stringify(h.call('probeOutboundAnswerQuality')));
  assert.match(out.result, /^ok bimodal: ring spike at 25s \(band 24-26s/);
  assert.match(out.result, /nothing was set/);
  assert.match(out.result, /OUTBOUND_ANSWER_QUALITY stays off/);
  assert.deepEqual(out.suggested, {
    OUTBOUND_VM_RING_SEC: 24,
    OUTBOUND_VM_RING_TOLERANCE_SEC: 1,
    OUTBOUND_MIN_TALK_SEC: 15,
    OUTBOUND_ANSWER_QUALITY: 'off',
  });
  assert.equal(out.quadrants.bandShortTalk, 260);
  assert.equal(out.byAttempts.length, 3);
  assert.equal(conn.closed, true);
  // The probe NEVER writes a Script Property other than self-clearing its
  // own window. If it ever set the values it suggests, the "measure, then
  // decide" separation the plan rests on would be gone.
  assert.equal(h.state.props.OUTBOUND_VM_RING_SEC, undefined);
  assert.equal(h.state.props.OUTBOUND_ANSWER_QUALITY, undefined);
});

test('probe: the repeat check is an INDEPENDENT estimate, reported as agreement', function () {
  installProbe_(probeConn_(probeJson1_(), PROBE_JSON2_));
  const ok = h.call('probeOutboundAnswerQuality');
  assert.equal(ok.repeat.modalRingSec, 25);
  assert.equal(ok.repeat.agreesWithSpike, true);
  assert.equal(ok.repeat.modalRingSecNoInstant, 25);
  assert.equal(ok.repeat.agreesWithSpikeNoInstant, true);
  assert.match(ok.result, /repeat-callee modal ring \(instant excluded\) 25s AGREES/);
  assert.match(ok.result, /unfiltered 25s AGREES/);

  // Same spike, but repeat callees answer at 40s — two methods disagreeing
  // is exactly what the operator must see before trusting the band.
  installProbe_(probeConn_(probeJson1_({
    repeatRingHist: hist_({ 40: 70, 25: 3 }),
    repeatRingHistNoInstant: hist_({ 40: 70, 25: 3 }),
  }), PROBE_JSON2_));
  const dis = h.call('probeOutboundAnswerQuality');
  assert.equal(dis.repeat.agreesWithSpike, false);
  assert.equal(dis.repeat.agreesWithSpikeNoInstant, false);
  assert.match(dis.result, /\(instant excluded\) 40s DISAGREES/);
  assert.match(dis.result, /^ok bimodal/, 'a disagreement is disclosed, not a verdict downgrade');
});

test('probe: the window reports whether it was ANCHORED to the data', function () {
  // Why this is not cosmetic: a fallback to the calendar produces the SAME
  // dates as an anchor that happens to land on yesterday, so a silent anchor
  // failure is invisible without this -- and the anchor exists precisely to
  // stop the window covering days with no data. Pinned in source across all
  // five tools (probeOutboundCallMix joined 2026-10-21), since the probe
  // suite mocks the connection and never runs the anchor query.
  const sites = OB_SRC.match(/anchoredToData: !!win\.anchoredTo/g) || [];
  assert.equal(sites.length, 5,
    'all five outbound tools must disclose it, got ' + sites.length);
  const anchors = OB_SRC.match(/anchor = obProbeAnchorDate_\(conn\)/g) || [];
  assert.equal(anchors.length, 5, 'and each must capture the anchor it resolved');
  assert.match(OB_SRC, /anchored to the latest data/,
    'the human-readable label must say so too');
});

test('probe: the instant-excluded repeat SQL is actually built (source pin)', function () {
  // Why a SOURCE pin and not a behavioural one: the probe suite drives a
  // MOCKED connection that returns fixture JSON keyed by field name, so the
  // query text is never executed and a typo in it would leave every test
  // green. Found by a bite-check that refused to bite.
  assert.match(OB_SRC, /'repeatRingHistNoInstant',\s*\(SELECT/,
    'the instant-excluded histogram must be selected under the key the reader expects');
  // And the exclusion must reuse #65's definition of instant rather than a
  // local copy, or the two tools disagree about which rows they mean.
  const frag = OB_SRC.slice(OB_SRC.indexOf("'repeatRingHistNoInstant'"));
  const stmt = frag.slice(0, frag.indexOf('rr2)'));
  assert.match(stmt, /ring_seconds > '\s*\+\s*OB_INSTANT_RING_SEC_/,
    'the instant floor must come from OB_INSTANT_RING_SEC_, got: ' + stmt.slice(0, 400));
  assert.match(stmt, /HAVING count\(\*\) >= 2/,
    'it must still be a REPEAT-callee check, not a plain histogram');
  assert.match(stmt, /GROUP BY 1,2/, 'grouped by (callee, ring) like its unfiltered twin');
});

test('probe: the instant-excluded repeat check rescues a SWAMPED signal', function () {
  // The 09-18 live shape: the unfiltered check peaks at 0s because 40.6% of
  // connects ring <= 1s and sit in that one bucket regardless of destination,
  // so it DISAGREED with a perfectly good spike. Excluding the instant rows
  // must recover the real per-destination timeout — which is the whole point
  // of the second histogram.
  installProbe_(probeConn_(probeJson1_({
    repeatRingHist: hist_({ 0: 900, 25: 60 }),          // swamped by instant
    repeatRingHistNoInstant: hist_({ 25: 60, 31: 4 }),  // the signal underneath
  }), PROBE_JSON2_));
  const out = h.call('probeOutboundAnswerQuality');
  assert.equal(out.repeat.modalRingSec, 0, 'the unfiltered reading is kept, not replaced');
  assert.equal(out.repeat.agreesWithSpike, false, 'and it still reads as a disagreement');
  assert.equal(out.repeat.modalRingSecNoInstant, 25);
  assert.equal(out.repeat.agreesWithSpikeNoInstant, true,
    'while the instant-excluded reading AGREES — the disagreement was an artifact');
  assert.match(out.result, /\(instant excluded\) 25s AGREES/);
  assert.match(out.result, /unfiltered 0s DISAGREES/,
    'both must appear, so the 0s peak stays visible as the thing explained');
});

test('probe: no spike → INCONCLUSIVE, EXPLORATORY cut only, no suggestion, params KEPT', function () {
  const flat = {};
  for (let i = 1; i <= 60; i++) flat[i] = 20;
  const conn = probeConn_(probeJson1_({ conn1: total_(flat), ringHist: hist_(flat) }), PROBE_JSON2_);
  installProbe_(conn);
  const out = JSON.parse(JSON.stringify(h.call('probeOutboundAnswerQuality')));
  assert.match(out.result, /^INCONCLUSIVE /);
  assert.match(out.result, /do NOT set OUTBOUND_VM_RING_SEC or enable OUTBOUND_ANSWER_QUALITY/);
  // The line that must never blur: a refusal carries the cross-tab for
  // DIAGNOSIS, and carries no parameter anyone could set.
  assert.equal(out.suggested, undefined, 'a refusal must not smuggle a number out');
  assert.equal(out.band, undefined, 'and no measured band either');
  assert.equal(out.quadrants, undefined, 'the MEASURED slot stays empty on a refusal');
  assert.ok(out.exploratory, 'but the cross-tab is still produced — the gap the live run exposed');
  assert.match(out.exploratory.note, /^EXPLORATORY/);
  assert.match(out.exploratory.note, /not measured parameters and must not be set as any/);
  assert.equal(out.exploratory.refusedBecause, 'flat', 'says WHICH gate refused');
  assert.ok(out.exploratory.quadrants, 'the cut itself');
  assert.match(out.result, /EXPLORATORY ring×talk cut/,
    'the verdict line says so too — the payload alone is not where a reader looks first');
  assert.equal(conn.prepared.length, 2, 'the exploratory cut is a real second query');
  // A refused run still carries the FWHM edges it walked before failing a
  // gate, and they span most of a flat histogram — so an agreement check
  // that forgets to require a spike reports the repeat-callee evidence as
  // CONFIRMING a band that was just rejected.
  assert.equal(out.repeat.modalRingSec, 25, 'the independent estimate is still reported');
  assert.equal(out.repeat.agreesWithSpike, false,
    'there is no spike to agree with — agreement is never claimed on a refusal');
  // The self-cleaning rule: only a clean verdict clears the window, so the
  // widen-and-re-run loop re-measures the same range.
  assert.equal(h.state.props.OUTBOUND_PROBE_FROM, '2026-08-01');
});

test('probe: a refusal with NO usable peak gets NO exploratory cut either', function () {
  // A too-few-rows refusal returns before the FWHM edges are computed, so
  // there is no observed band to cut at. Cutting at nothing would be worse
  // than not cutting — the block must be ABSENT, not empty-but-present.
  const tiny = { 1: 20, 2: 30, 25: 25, 26: 10 };
  const conn = probeConn_(probeJson1_({ conn1: total_(tiny), ringHist: hist_(tiny) }), PROBE_JSON2_);
  installProbe_(conn);
  const out = JSON.parse(JSON.stringify(h.call('probeOutboundAnswerQuality')));
  assert.match(out.result, /^INCONCLUSIVE /);
  assert.equal(out.spike.reason, 'too-few-rows');
  assert.equal(out.exploratory, undefined);
  assert.equal(out.suggested, undefined);
  assert.equal(conn.prepared.length, 1, 'no band, no second query — the original rule still holds');
  assert.doesNotMatch(out.result, /EXPLORATORY/);
});

test('probe: the clean run self-clears its window params (and only then)', function () {
  installProbe_(probeConn_(probeJson1_(), PROBE_JSON2_));
  h.call('probeOutboundAnswerQuality');
  assert.equal(h.state.props.OUTBOUND_PROBE_FROM, undefined);
  assert.equal(h.state.props.OUTBOUND_PROBE_TO, undefined);
});

test('probe: spike detection reads the SINGLE-ATTEMPT histogram, never all-attempts', function () {
  // The capture detail the plan missed: `connected` can come from a later
  // leg while `ring_seconds` describes the first, so a multi-attempt row
  // mixes two legs' facts. Feed a clean single-attempt histogram and a
  // deliberately corrupted all-attempts one; the verdict must follow the
  // former.
  const junk = {};
  for (let i = 1; i <= 60; i++) junk[i] = 500;
  installProbe_(probeConn_(probeJson1_({ ringHistAll: hist_(junk) }), PROBE_JSON2_));
  const out = h.call('probeOutboundAnswerQuality');
  assert.match(out.result, /^ok bimodal: ring spike at 25s/);
  assert.ok(out.ringHistAllAttempts.length, 'still REPORTED — nothing is hidden');
});

test('probe: query 1 binds the window and scopes every sub-select to connected rows', function () {
  const conn = probeConn_(probeJson1_(), PROBE_JSON2_);
  installProbe_(conn);
  h.call('probeOutboundAnswerQuality');
  const q1 = conn.prepared[0];
  const binds = (q1.sql.match(/\?::date/g) || []).length;
  assert.ok(binds >= 20, 'every sub-select carries the window');
  assert.equal(Object.keys(q1.p).length, binds, 'every placeholder is bound');
  for (let i = 1; i + 1 <= binds; i += 2) {
    assert.equal(q1.p[i], '2026-08-01');
    assert.equal(q1.p[i + 1], '2026-08-28');
  }
  assert.match(q1.sql, /AND connected /, 'ring length only means anything on a connect');
  assert.match(q1.sql, /COALESCE\(attempts,1\) = 1/);
  // PHI: aggregates only. The repeat check groups BY the hash and returns
  // counts; no hash, number or call id may be selected out.
  assert.ok(!/SELECT callee_hash[^,)]*\)::text/.test(q1.sql));
  assert.ok(!/json_agg\([^)]*callee_hash/.test(q1.sql),
    'a hash must never reach the payload');
});

test('probe: query 2 cuts at the RESOLVED band with bound ints, in positional order', function () {
  const conn = probeConn_(probeJson1_(), PROBE_JSON2_);
  installProbe_(conn);
  h.call('probeOutboundAnswerQuality');
  assert.equal(conn.prepared.length, 2);
  const q2 = conn.prepared[1];
  // 19 params: 4 quadrant triples, the half-open threshold, the quadrant
  // window, the attempts band, the attempts window.
  assert.equal(Object.keys(q2.p).length, 19);
  assert.equal(q2.p[1], 24); assert.equal(q2.p[2], 26); assert.equal(q2.p[3], 15);
  assert.equal(q2.p[13], 24, 'the half-open reading uses the LEFT edge');
  assert.equal(q2.p[14], '2026-08-01'); assert.equal(q2.p[15], '2026-08-28');
  assert.equal(q2.p[16], 24); assert.equal(q2.p[17], 26);
  assert.equal(q2.p[18], '2026-08-01'); assert.equal(q2.p[19], '2026-08-28');
  // BOTH out-of-band cells, not just one: a NULL ring is counted by
  // `NOT BETWEEN` as NULL, so a cell missing the guard drops those rows
  // from the quadrants entirely and the four cells quietly stop summing.
  assert.equal((q2.sql.match(/ring_seconds IS NULL OR ring_seconds NOT BETWEEN/g) || []).length, 2,
    'a NULL ring must land OUTSIDE the band in every out-of-band cell');
  assert.match(q2.sql, /'total', count\(\*\)/,
    'the total is what makes a non-summing quadrant set visible');
});

test('probe: admin-gated, Neon-down is FAILED, a bad window throws', function () {
  installProbe_(probeConn_(probeJson1_(), PROBE_JSON2_));
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  assert.match(h.call('probeOutboundAnswerQuality').result, /^FAILED \(Neon unreachable\)/);

  installProbe_(probeConn_(probeJson1_(), PROBE_JSON2_));
  h.state.props.OUTBOUND_PROBE_FROM = '2026-09-01';
  h.state.props.OUTBOUND_PROBE_TO = '2026-08-01';
  assert.throws(function () { h.call('probeOutboundAnswerQuality'); }, /from <= to/);

  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  assert.throws(function () { h.call('probeOutboundAnswerQuality'); }, /admin/i);
  h.state.testUser = null;
});

test('probe: unset window props default to a ~28-day range ending yesterday', function () {
  installProbe_(probeConn_(probeJson1_(), PROBE_JSON2_));
  delete h.state.props.OUTBOUND_PROBE_FROM;
  delete h.state.props.OUTBOUND_PROBE_TO;
  const out = h.call('probeOutboundAnswerQuality');
  const days = Math.round(
    (new Date(out.window.to + 'T12:00:00Z') - new Date(out.window.from + 'T12:00:00Z')) / 86400000);
  assert.equal(days, 27, 'a distribution needs more mass than the vetting check\'s parity count');
  // P16: script TZ, or an evening run defaults "yesterday" to a partial,
  // still-importing day.
  assert.match(OB_SRC, /function obProbeWindow_[\s\S]*?Utilities\.formatDate\(d, TZ,/);
});

test('probe: the source keeps its read-only contract', function () {
  const body = OB_SRC.slice(OB_SRC.indexOf('function probeOutboundAnswerQuality'));
  const probe = body.slice(0, body.indexOf('\nfunction obProbeSpikeHint_'));
  assert.ok(!/setProperty\(/.test(probe), 'the probe measures; it never sets a parameter');
  assert.ok(!/INSERT |UPDATE |DELETE /.test(probe), 'read-only against Neon');
  assert.match(probe, /assertAdmin_\(\);/);
  assert.match(probe, /neonNoteEgress_\([^,]+, 'outbound-probe'\)/,
    'every Neon read is egress-metered with a surface label (EA-1)');
});

// ══ probeOutboundInstantConnects — (c), the 0-1s population ════════════════
//
// The first answer-quality run found 40.6% of connected single-attempt calls
// recording a ring of 0-1s, which caps any ring-based classifier at ~60% of
// the population. This probe's job is to say WHICH of two causes it is, since
// they need opposite fixes: a wrong CONNECTED timestamp (recoverable from the
// journey we already store) or genuinely instant connects (permanent, and the
// classifier must exclude and disclose them). The tests below spend their
// effort on that fork and on the refusal between them.

// ── The pure derivation ────────────────────────────────────────────────────

test('instant/derive: the EXTERNAL leg is found by its marker, not by position', function () {
  // An outbound group can carry the agent's own leg first, so position is not
  // the identifier. '(external number)' is the AUTHORITATIVE marker, and it
  // stays first so a capture-side fix that starts labelling the leg wins here
  // with no reader change — measured, it currently never fires on outbound
  // (see the fallback tests below).
  const j = JSON.stringify([
    { t: '09:00:00', name: 'Ann Agent', kind: 'leg', secs: 30, talk: 25 },
    { t: '09:00:01', name: '(external number)', kind: 'answer', secs: 40, talk: 18, hold: 2 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 20, 'secs 40 − talk 18 − hold 2');
});

test('instant/derive: absent evidence is null, never a zero', function () {
  // A zero here would read as "connected instantly" and land in the very
  // bucket under investigation — the one place a default is most harmful.
  assert.equal(h.ctx.obInstantDerivedRing_(null), null);
  assert.equal(h.ctx.obInstantDerivedRing_('not json'), null);
  assert.equal(h.ctx.obInstantDerivedRing_('[]'), null);
  assert.equal(h.ctx.obInstantDerivedRing_(JSON.stringify([
    { name: 'Ann Agent', secs: 10 }])), null, 'no external leg at all');
  assert.equal(h.ctx.obInstantDerivedRing_(JSON.stringify([
    { name: '(external number)', talk: 5 }])), null, 'external leg with no duration');
});

test('instant/derive: never negative, and missing talk/hold count as zero', function () {
  assert.equal(h.ctx.obInstantDerivedRing_(JSON.stringify([
    { name: '(external number)', secs: 5, talk: 90 }])), 0, 'clamped, not negative');
  assert.equal(h.ctx.obInstantDerivedRing_(JSON.stringify([
    { name: '(external number)', secs: 12 }])), 12);
});

// The MEASURED fallback (probeOutboundJourneyShape, live 2026-09-18). The
// '(external number)' marker resolved 0 of 600 sampled rows, and the shape
// diagnostic showed why: `icBuildJourney_` labels an event from CALLEE_NAME,
// which an outbound dial leaves blank, so every outbound external leg is
// named '(unknown)'. On the answer key (rows that provably rang >= 17s) the
// first 'unknown'-class event covered 100% of rows at a median 27s with every
// value a real ring, and read a median 1s on the instant group — it tracks
// the stored ring across both populations, which an internal hop would not.

test('instant/derive: falls back to the first unknown-class leg (the measured marker)', function () {
  // The live outbound shape: two events, both '(unknown)', no marker in sight.
  const j = JSON.stringify([
    { t: '09:00:00', name: '(unknown)', kind: 'answer', secs: 45, talk: 18 },
    { t: '09:00:46', name: '(unknown)', kind: 'leg', secs: 80 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 27, 'secs 45 − talk 18, from the FIRST unknown leg');
});

test('instant/derive: the explicit marker still outranks an earlier unknown leg', function () {
  // Ordering matters: if a capture fix starts labelling the external leg, the
  // fallback must not shadow it from an earlier position.
  const j = JSON.stringify([
    { name: '(unknown)', kind: 'leg', secs: 90 },
    { name: '(external number)', kind: 'answer', secs: 40, talk: 18, hold: 2 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 20, 'the marked leg wins, not the first unknown one');
});

test('instant/derive: the fallback is by CLASS, so a leading queue is skipped', function () {
  // 12% of the sampled instant rows passed through a queue first. A queue
  // event classes as 'queue' whatever its name, so measuring it is impossible
  // here — a bare ev[0] fallback would have measured the hold music.
  const j = JSON.stringify([
    { name: '(unknown)', kind: 'queue', secs: 12 },
    { name: '(unknown)', kind: 'answer', secs: 30, talk: 25 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 5, 'the queue leg is not the external leg');
});

test('instant/derive: an unknown leg with no duration REFUSES rather than hunting on', function () {
  // Same rule as the marker arm: absent evidence is null. Walking past it to
  // a later leg would silently measure a different call segment.
  assert.equal(h.ctx.obInstantDerivedRing_(JSON.stringify([
    { name: '(unknown)', kind: 'leg', talk: 5 },
    { name: '(unknown)', kind: 'answer', secs: 30 },
  ])), null);
});

// ── The pure verdict ───────────────────────────────────────────────────────

const instStats_ = (share, median, rungMedian) => ({
  instant: { sampled: 300, realRingShare: share, medianDerived: median },
  rung: { sampled: 300, realRingShare: 0.95, medianDerived: rungMedian == null ? 21 : rungMedian },
});

test('instant/verdict: a healthy derived ring means the TIMESTAMP is wrong (recoverable)', function () {
  const v = h.ctx.obInstantVerdict_(instStats_(0.82, 19));
  assert.equal(v.code, 'ok');
  assert.equal(v.reason, 'connected-timestamp');
  assert.match(v.text, /RECOVERABLE from the journey/);
  assert.match(v.text, /82\.0%/, 'one decimal, like every other share here');
});

test('instant/verdict: no derived ring either means the calls really ARE instant', function () {
  const v = h.ctx.obInstantVerdict_(instStats_(0.04, 0));
  assert.equal(v.code, 'ok');
  assert.equal(v.reason, 'carrier-instant');
  assert.match(v.text, /must EXCLUDE them/);
  assert.match(v.text, /reachable population is the remainder/);
});

test('instant/verdict: the middle is REFUSED, not split down the middle', function () {
  // The two causes need opposite fixes, so averaging them would send the
  // remedy in one direction for calls that need the other.
  const v = h.ctx.obInstantVerdict_(instStats_(0.4, 6));
  assert.equal(v.code, 'INCONCLUSIVE');
  assert.equal(v.reason, 'mixed');
  assert.match(v.text, /BOTH causes are present, and they need opposite fixes/);
});

test('instant/verdict: no journeys to cross-check is INCONCLUSIVE, not carrier-instant', function () {
  // The dangerous default: zero samples gives share 0, which without this
  // guard reads as the strongest possible "genuinely instant" evidence.
  const v = h.ctx.obInstantVerdict_({ instant: { sampled: 0, realRingShare: 0 } });
  assert.equal(v.code, 'INCONCLUSIVE');
  assert.equal(v.reason, 'no-journeys');
});

// ── Concentration ──────────────────────────────────────────────────────────

test('instant/concentration: a few agents carrying the instant rows is flagged', function () {
  const agents = [];
  for (let i = 0; i < 12; i++) {
    agents.push({ agent: 'A' + i, n: 200, instant: i < 5 ? 160 : 4 });
  }
  const c = h.ctx.obInstantConcentration_(agents);
  assert.equal(c.concentrated, true);
  assert.equal(c.top.length, 5);
  assert.equal(c.top[0].rate, 0.8);
});

test('instant/concentration: the ACTIONABLE list is by RATE, the measure is by VOLUME', function () {
  // The trap this separation exists for: a very busy agent with a NORMAL
  // instant rate out-volumes everyone and would head a volume-sorted list —
  // sending someone to inspect the wrong phone. Zed has the most instant
  // calls; Ann has the anomalous rate.
  const agents = [
    { agent: 'Zed', n: 4000, instant: 600 },   // rate 0.15, top volume
    { agent: 'Ann', n: 200, instant: 180 },    // rate 0.90, the anomaly
    { agent: 'Bob', n: 200, instant: 20 },
    { agent: 'Cid', n: 200, instant: 20 },
    { agent: 'Dee', n: 200, instant: 20 },
    { agent: 'Eve', n: 200, instant: 20 },
    { agent: 'Fay', n: 200, instant: 20 },
  ];
  const c = h.ctx.obInstantConcentration_(agents);
  assert.equal(c.top[0].agent, 'Ann', 'the actionable list leads with the RATE outlier');
  assert.ok(c.topShare > 0.8, 'while the concentration MEASURE still counts Zed\'s volume');
});

test('instant/concentration: thin agents cannot swing the verdict', function () {
  // Six evenly-spread real agents plus five tiny all-instant ones. Without
  // the minimum-calls filter the tiny ones own the top 5 and the whole
  // population reads as "concentrated" on agents with 5 calls each.
  const agents = [];
  for (let i = 0; i < 6; i++) agents.push({ agent: 'Real' + i, n: 400, instant: 150 });
  for (let i = 0; i < 5; i++) agents.push({ agent: 'Thin' + i, n: 5, instant: 5 });
  const c = h.ctx.obInstantConcentration_(agents);
  assert.equal(c.concentrated, false);
  assert.equal(c.agents, 6, 'the five 5-call agents are not rated at all');
});

test('instant/concentration: a SMALL roster is judged against an even spread', function () {
  // Six agents sharing the instant rows EVENLY already put 83% in the top
  // five — a raw top-5 threshold calls that concentrated, which is an
  // artefact of the roster size and not a finding.
  const even = [];
  for (let i = 0; i < 6; i++) even.push({ agent: 'E' + i, n: 400, instant: 150 });
  const c = h.ctx.obInstantConcentration_(even);
  assert.equal(c.concentrated, false, 'even is never concentrated, however few agents');
  assert.ok(c.topShare > 0.8, 'even though the raw top-5 share is high');
  assert.equal(c.evenBaseline, 0.833, 'and the baseline it was judged against is reported');
});

test('instant/concentration: too few RATED agents is null, not a verdict', function () {
  // Two agents clear the minimum. Two agents cannot establish whether a
  // population is concentrated — there is nothing for them to be concentrated
  // against.
  const agents = [{ agent: 'A', n: 400, instant: 300 }, { agent: 'B', n: 400, instant: 250 },
                  { agent: 'C', n: 4, instant: 4 }];
  assert.equal(h.ctx.obInstantConcentration_(agents).concentrated, null);
});

test('instant/concentration: an even spread is not flagged', function () {
  const agents = [];
  for (let i = 0; i < 12; i++) agents.push({ agent: 'A' + i, n: 200, instant: 80 });
  assert.equal(h.ctx.obInstantConcentration_(agents).concentrated, false);
});

test('instant/concentration: thin agents are excluded, and too few to judge is null', function () {
  const thin = [{ agent: 'A', n: 5, instant: 5 }, { agent: 'B', n: 3, instant: 3 }];
  assert.equal(h.ctx.obInstantConcentration_(thin).concentrated, null,
    'an agent with 5 calls cannot carry a verdict');
  assert.equal(h.ctx.obInstantConcentration_([]).concentrated, null);
});

// ── End to end ─────────────────────────────────────────────────────────────

function instConn_(j1, j2) {
  const conn = {
    prepared: [], closed: false,
    prepareStatement: function (s) {
      const ps = { _p: {}, sql: s, setString: function (i, v) { ps._p[i] = v; },
                   setInt: function (i, v) { ps._p[i] = v; } };
      ps.executeQuery = function () {
        conn.prepared.push({ sql: s, p: ps._p });
        const j = /'buckets'/.test(s) ? j1 : j2;
        let n = 0;
        return { next: function () { return n++ === 0; },
                 getString: function () { return j; }, close: function () {} };
      };
      ps.close = function () {};
      return ps;
    },
    close: function () { conn.closed = true; },
  };
  return conn;
}

// Shaped on the live 2026-09-15 population: ~40% instant, a long human decay,
// the 17-32s spike region, and almost nothing past 32s.
const INST_J1_ = JSON.stringify({
  buckets: [{ ring: 0, n: 26854, talkMedian: 41, talkAvg: 96 },
            { ring: 2, n: 21609, talkMedian: 55, talkAvg: 120 },
            { ring: 17, n: 17280, talkMedian: 38, talkAvg: 88 },
            { ring: 33, n: 464, talkMedian: 60, talkAvg: 140 }],
  agents: [{ agent: 'Ann', n: 900, instant: 380 }, { agent: 'Bob', n: 800, instant: 300 },
           { agent: 'Cid', n: 700, instant: 260 }, { agent: 'Dee', n: 600, instant: 240 },
           { agent: 'Eve', n: 500, instant: 200 }, { agent: 'Fay', n: 400, instant: 150 },
           { agent: 'Gil', n: 300, instant: 120 }, { agent: 'Hal', n: 6, instant: 6 }],
  days: [{ d: '2026-09-01', n: 2400, instant: 980 }, { d: '2026-09-02', n: 2300, instant: 940 }],
});
function instJourneys_(instantDerived, rungDerived) {
  const mk = (grp, secs) => ({ grp: grp,
    journey: JSON.stringify([{ name: 'Ann Agent', secs: 5 },
                             { name: '(external number)', secs: secs + 30, talk: 30 }]) });
  return JSON.stringify(
    instantDerived.map((s) => mk('instant', s)).concat(rungDerived.map((s) => mk('rung', s))));
}

function installInstant_(conn) {
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  h.state.props = { OUTBOUND_PROBE_FROM: '2026-08-18', OUTBOUND_PROBE_TO: '2026-09-14' };
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
}

test('instant: a wrong-timestamp population is diagnosed, with the control group quoted', function () {
  const conn = instConn_(INST_J1_, instJourneys_([18, 19, 20, 21, 22], [20, 21, 22, 23, 24]));
  installInstant_(conn);
  const out = JSON.parse(JSON.stringify(h.call('probeOutboundInstantConnects')));
  assert.equal(out.verdict, 'connected-timestamp');
  assert.match(out.result, /^ok \(connected-timestamp\)/);
  assert.match(out.result, /40\.6% of connected single-attempt calls ring <= 1s/);
  assert.match(out.result, /CONTROL: calls that provably rang/,
    'the derived number means nothing without the group that provably rang');
  assert.equal(out.instant.realRingShare, 1);
  assert.equal(out.instant.medianDerived, 20);
  assert.equal(out.rung.medianDerived, 22);
  assert.equal(conn.closed, true);
});

test('instant: a genuinely-instant population is diagnosed as permanent', function () {
  const conn = instConn_(INST_J1_, instJourneys_([0, 0, 0, 1, 0], [20, 21, 22, 23, 24]));
  installInstant_(conn);
  const out = h.call('probeOutboundInstantConnects');
  assert.equal(out.verdict, 'carrier-instant');
  assert.match(out.result, /^ok \(carrier-instant\)/);
  assert.match(out.result, /must EXCLUDE them/);
});

test('instant: the mixed case refuses rather than averaging two opposite remedies', function () {
  // 4 real rings out of 10 = 0.4, strictly inside the refusal band (0.2, 0.5).
  const conn = instConn_(INST_J1_, instJourneys_([0, 0, 0, 20, 21, 0, 22, 0, 23, 0],
                                                 [20, 21, 22, 23, 24]));
  installInstant_(conn);
  const out = h.call('probeOutboundInstantConnects');
  assert.equal(out.verdict, 'mixed');
  assert.match(out.result, /^INCONCLUSIVE \(mixed\)/);
});

test('instant: too thin a window refuses BEFORE fetching any journey', function () {
  const thin = JSON.stringify({ buckets: [{ ring: 0, n: 40 }, { ring: 2, n: 30 }],
                                agents: [], days: [] });
  const conn = instConn_(thin, instJourneys_([20], [20]));
  installInstant_(conn);
  const out = h.call('probeOutboundInstantConnects');
  assert.match(out.result, /^INCONCLUSIVE \(only 70 connected single-attempt calls/);
  assert.match(out.result, /widen OUTBOUND_PROBE_FROM/);
  assert.equal(out.verdict, undefined);
  assert.equal(conn.prepared.length, 1, 'no point sampling journeys from a window this thin');
});

test('instant: query 1 scopes to CONNECTED single-attempt rows with a ring, window bound', function () {
  const conn = instConn_(INST_J1_, instJourneys_([20], [20]));
  installInstant_(conn);
  h.call('probeOutboundInstantConnects');
  const q1 = conn.prepared[0].sql;
  assert.match(q1, /AND connected AND COALESCE\(attempts,1\) = 1 AND ring_seconds IS NOT NULL/);
  const binds = (q1.match(/\?::date/g) || []).length;
  assert.ok(binds >= 6, 'every sub-select carries the window');
  assert.equal(Object.keys(conn.prepared[0].p).length, binds, 'every placeholder is bound');
  assert.equal(conn.prepared[0].p[1], '2026-08-18');
  assert.equal(conn.prepared[0].p[2], '2026-09-14');
  // PHI: aggregates only. The journey sample is fetched, but no phone, hash
  // or call id may be selected in either statement.
  const all = conn.prepared.map((x) => x.sql).join('\n');
  assert.ok(!/callee_hash/.test(all), 'no hash leaves the database');
  assert.ok(!/call_id/.test(all), 'no call id either');
});

test('instant: the journey sample takes a matched CONTROL group, newest first', function () {
  const conn = instConn_(INST_J1_, instJourneys_([20], [20]));
  installInstant_(conn);
  h.call('probeOutboundInstantConnects');
  const q2 = conn.prepared[1].sql;
  assert.match(q2, /'instant' AS grp/);
  // Anchored on the real second SELECT, not on the words appearing anywhere:
  // a pin that a commented-out clause still satisfies is not a pin.
  assert.match(q2, /UNION ALL \(SELECT 'rung' AS grp/,
    'the control group is what makes the number mean anything');
  assert.match(q2, /ring_seconds <= 1 AND journey IS NOT NULL/);
  assert.match(q2, /ring_seconds >= 17 AND journey IS NOT NULL/);
  assert.equal((q2.match(/ORDER BY call_date DESC/g) || []).length, 2, 'newest first, both groups');
  assert.equal((q2.match(/LIMIT 300/g) || []).length, 2);
});

test('instant: a journey with no external leg is counted, not silently dropped', function () {
  const rows = JSON.stringify([
    { grp: 'instant', journey: JSON.stringify([{ name: 'Ann Agent', secs: 9 }]) },
    { grp: 'instant', journey: JSON.stringify([{ name: '(external number)', secs: 50, talk: 30 }]) },
    { grp: 'rung', journey: JSON.stringify([{ name: '(external number)', secs: 51, talk: 30 }]) },
  ]);
  const conn = instConn_(INST_J1_, rows);
  installInstant_(conn);
  const out = h.call('probeOutboundInstantConnects');
  assert.equal(out.instant.noExternalLeg, 1,
    'an unusable blob is reported — a silently smaller sample is a quietly weaker claim');
  assert.equal(out.instant.sampled, 1);
});

test('instant: admin-gated, Neon-down is FAILED, a bad window throws', function () {
  installInstant_(instConn_(INST_J1_, instJourneys_([20], [20])));
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  assert.match(h.call('probeOutboundInstantConnects').result, /^FAILED \(Neon unreachable\)/);

  installInstant_(instConn_(INST_J1_, instJourneys_([20], [20])));
  h.state.props.OUTBOUND_PROBE_FROM = '2026-09-20';
  assert.throws(function () { h.call('probeOutboundInstantConnects'); }, /from <= to/);

  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  assert.throws(function () { h.call('probeOutboundInstantConnects'); }, /admin/i);
  h.state.testUser = null;
});

test('instant: the source keeps its read-only contract', function () {
  const body = OB_SRC.slice(OB_SRC.indexOf('function probeOutboundInstantConnects'));
  const probe = body.slice(0, body.indexOf('\n// ------'));
  assert.ok(!/setProperty\(/.test(probe), 'it measures; it never sets a parameter');
  assert.ok(!/clearToolParamsAfterCleanRun_/.test(probe),
    'and it does not clear the window either — the answer-quality probe owns those props');
  assert.ok(!/INSERT |UPDATE |DELETE /.test(probe), 'read-only against Neon');
  assert.match(probe, /assertAdmin_\(\);/);
  assert.match(probe, /neonNoteEgress_\([^,]+, 'outbound-instant'\)/);
});

// ---------------------------------------------------------------------------
// The journey-shape DIAGNOSTIC (2026-09-18). `probeOutboundInstantConnects`
// came back `no-journeys` on a live run -- zero usable external legs in 600
// sampled rows -- because `obInstantDerivedRing_` matches ONE name mask and
// `icBuildJourney_` emits several. These pin the diagnostic that decides the
// fix, and the property that makes it a diagnostic rather than a shape dump:
// it separates the two causes the old null conflated.
// ---------------------------------------------------------------------------

test('jshape: every mask branch icBuildJourney_ can emit gets its own CLASS', function () {
  const c = h.ctx.obJourneyNameClass_;
  assert.equal(c({ name: '(external number)' }), 'extNumber');
  assert.equal(c({ name: '(external caller)' }), 'extCaller');
  assert.equal(c({ name: 'A.P.' }), 'initials', 'cdrMaskExternalName_ output');
  assert.equal(c({ name: 'R.' }), 'initials', 'a single-word CNAM masks to one initial');
  assert.equal(c({ name: '(unknown)' }), 'unknown', 'empty / N/A callee name');
  assert.equal(c({ name: 'A_Q_CSR', kind: 'queue' }), 'queue', 'kind wins over the name');
  assert.equal(c({ name: 'Sonia Martinez' }), 'other', 'an internal agent CNAM');
  assert.equal(c(null), 'other');
});

test('jshape: the class is the ONLY thing derived from a name (no CNAM can leak)', function () {
  // The guard that keeps this probe inside the PHI rule: whatever goes in,
  // what comes out is one of six fixed strings.
  const CLASSES = ['extNumber', 'extCaller', 'initials', 'unknown', 'queue', 'other'];
  ['Jane Q Public', '+15551234567', 'ACME PHARMACY LLC', '', 'N/A'].forEach(function (n) {
    assert.ok(CLASSES.indexOf(h.ctx.obJourneyNameClass_({ name: n })) >= 0,
      'class for ' + JSON.stringify(n) + ' is one of the six, never the name');
  });
});

test('jshape: derived ring is secs minus talk and hold, floored at 0, null without secs', function () {
  const r = h.ctx.obJourneyEventRing_;
  assert.equal(r({ secs: 30, talk: 8, hold: 2 }), 20);
  assert.equal(r({ secs: 30 }), 30, 'absent talk/hold count as zero');
  assert.equal(r({ secs: 5, talk: 90 }), 0, 'never negative');
  assert.equal(r({ talk: 8 }), null, 'no secs = absent evidence, never a zero');
  assert.equal(r(null), null);
});

test('jshape: the CURRENT marker\'s null is split into its two causes', function () {
  // This is the whole point of the diagnostic. The live probe reported 300
  // noExternalLeg and could not say whether the marker missed or the matched
  // event had no duration -- which need different fixes.
  const rows = [
    [{ name: '(external number)', secs: 30, talk: 5 }],        // resolves -> 25
    [{ name: '(external number)' }],                            // matched, no secs
    [{ name: 'A.P.', secs: 22, talk: 2 }],                      // no match (initials)
    [{ name: '(unknown)', secs: 19 }],                          // no match (unknown)
  ];
  const s = h.ctx.obJourneyMarkerScores_(rows);
  assert.equal(s.rows, 4);
  // Field-by-field, not deepEqual: the object is built inside the vm realm.
  assert.equal(s.current.derived, 1);
  assert.equal(s.current.nullNoMatch, 2, 'initials + unknown: the marker never matched');
  assert.equal(s.current.nullMatchNoSecs, 1, 'matched, but the event carried no duration');
});

test('jshape: each candidate marker is scored for coverage AND median, first-of-class', function () {
  const rows = [
    [{ name: 'Agent One', secs: 4 }, { name: 'A.P.', secs: 30, talk: 8, hold: 2 }],
    [{ name: 'Agent Two', secs: 3 }, { name: 'B.Q.', secs: 24, talk: 4 }],
    [{ name: 'Agent Three', secs: 2 }],
  ];
  const s = h.ctx.obJourneyMarkerScores_(rows);
  // The initials class is present on 2 of 3 rows and derives 20 and 20.
  assert.equal(s.candidates.initials.rows, 2);
  assert.equal(s.candidates.initials.coverage, 0.667);
  assert.equal(s.candidates.initials.medianDerived, 20);
  assert.equal(s.candidates.initials.realRingShare, 1, 'both are real rings');
  // The current marker finds nothing here -- the live failure, reproduced.
  assert.equal(s.current.derived, 0);
  assert.equal(s.current.nullNoMatch, 3);
  // Positional candidates are scored too, and firstEvent is the WRONG answer
  // on this fixture (it reads the internal hop at 2-4s), which is exactly the
  // discrimination the rung control group provides.
  assert.equal(s.candidates.firstEvent.rows, 3);
  assert.equal(s.candidates.firstEvent.medianDerived, 3);
  assert.equal(s.candidates.lastEvent.medianDerived, 20);
  assert.ok(!('rings' in s.candidates.initials), 'per-call values are dropped, never returned');
});

test('jshape: counts events and rows per class, and tracks secs availability', function () {
  const rows = [
    [{ name: '(external number)', secs: 10 }, { name: '(external number)' }],
    [{ name: 'A_Q_CSR', kind: 'queue', secs: 3 }, { name: '(unknown)', secs: 8 }],
  ];
  const s = h.ctx.obJourneyMarkerScores_(rows);
  assert.equal(s.classEvents.extNumber, 2, 'two events');
  assert.equal(s.rowsWithClass.extNumber, 1, 'but only one row holds them');
  assert.equal(s.classWithSecs.extNumber, 1, 'one of the two carries secs');
  assert.equal(s.classEvents.queue, 1);
  assert.equal(s.classEvents.unknown, 1);
  assert.equal(s.eventCountHist[2], 2, 'both rows carry two events');
  assert.equal(Object.keys(s.eventCountHist).length, 1);
});

// DIFFERENTIAL: the shape diagnostic's recommendation must agree with the
// marker the probe actually uses (2026-09-21).
//
// Why this exists: probeOutboundJourneyShape scored the first `unknown`-class
// event at a median 1s on the instant group, and probeOutboundInstantConnects
// -- which derives through obInstantDerivedRing_, whose fallback IS that same
// marker -- then reported 68s on a sample drawn by BYTE-IDENTICAL SQL. One of
// those numbers has to be wrong, and the pair of tools is exactly the shape
// this repo has been bitten by four times: a verification tool contradicting
// the thing it is verifying, during the investigation it exists to serve.
//
// So pin the invariant rather than the numbers: for a journey with no
// '(external number)' event -- the measured production shape, 0 of 600 sampled
// events carried one -- the `unknown` candidate the diagnostic REPORTS and the
// value obInstantDerivedRing_ RETURNS must be the same value, always. If they
// ever diverge, the recommendation cannot be trusted and neither can a verdict
// built on it.
test('diagnostic/marker parity: the unknown candidate equals what the live marker returns', function () {
  // No extNumber (never observed on outbound). Mixes the P-11 era's masked
  // names with the pre-P-11 '(unknown)' so both arms of the marker are hit.
  const NAMES = ['(unknown)', '(external caller)', 'A.P.', 'Ann Agent'];
  const KINDS = ['leg', 'answer', 'queue'];
  let seed = 12345;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  let compared = 0;
  for (let i = 0; i < 3000; i++) {
    const ev = [];
    for (let k = 0, n = 1 + rnd(4); k < n; k++) {
      const e = { name: NAMES[rnd(NAMES.length)], kind: KINDS[rnd(KINDS.length)] };
      if (rnd(10) > 0) e.secs = rnd(200);
      if (rnd(3) === 0) e.talk = rnd(120);
      if (rnd(5) === 0) e.hold = rnd(30);
      ev.push(e);
    }
    const cands = h.ctx.obJourneyMarkerScores_([ev]).candidates;
    // The marker prefers the P-11 MASKED external leg (initials, else
    // '(external caller)') and only falls back to '(unknown)' for pre-P-11
    // rows -- so the candidate it must agree with is era-dependent. One row
    // in, so each candidate's median IS that row's derived value.
    const pick = cands.initials.rows ? cands.initials
      : (cands.extCaller.rows ? cands.extCaller : cands.unknown);
    const reported = pick.rows ? pick.medianDerived : null;
    const live = h.ctx.obInstantDerivedRing_(JSON.stringify(ev));
    assert.equal(reported, live,
      'journey ' + JSON.stringify(ev) + ': diagnostic says ' + reported + ', marker returns ' + live);
    compared++;
  }
  assert.ok(compared >= 3000, 'the sweep actually ran');
});

test('diagnostic/marker parity holds over a MULTI-ROW sample, not just per journey', function () {
  // The sweep above feeds ONE journey per call, so a bug in the diagnostic's
  // accumulation ACROSS rows would be invisible to it -- which was the real
  // gap in the first version of this proof.
  //
  // The live POST-P-11 shape: 2 events, one masked-initials external leg
  // carrying the talk (small ring) and one '(unknown)' leg carrying none
  // (its whole duration reads as a residual). Picking the wrong one of these
  // two is exactly what produced the 1s-vs-68s disagreement.
  const journeys = [];
  for (let i = 0; i < 300; i++) {
    journeys.push([
      { name: 'A.P.', kind: 'answer', secs: 100 + i, talk: 99 + i },
      { name: '(unknown)', kind: 'leg', secs: 60 + i },
    ]);
  }
  const cand = h.ctx.obJourneyMarkerScores_(journeys).candidates.initials;
  const derived = journeys.map((ev) => h.ctx.obInstantDerivedRing_(JSON.stringify(ev)));
  const kept = derived.filter((v) => v !== null);
  assert.equal(kept.length, journeys.length, 'the marker resolved every row');
  assert.equal(cand.medianDerived, h.ctx.obInstantMedian_(kept), 'medians agree over 300 rows');
  const real = kept.filter((v) => v >= 3).length;
  assert.equal(cand.realRingShare, Math.round(real / kept.length * 1000) / 1000,
    'real-ring shares agree over 300 rows');
});

// THE P-11 ERA SPLIT (measured 2026-09-21). This is what made two runs of the
// same marker disagree, and it is worth pinning because the capture changed
// under the reader rather than the reader changing.
//
// P-11 shipped 2026-09-17, adding the icBuildJourney_ branch that names a
// CALLEE-external leg with its MASKED CNAM. Before it, that leg had no name
// branch that fired and fell through to '(unknown)'. So:
//   pre-P-11 rows  -> the external leg IS the first '(unknown)' event
//   post-P-11 rows -> the external leg is masked initials, and the remaining
//                     '(unknown)' is the OTHER leg, whose secs-talk-hold is a
//                     residual rather than a ring
// A marker that only knows the pre-P-11 rule silently reads the wrong leg on
// every row captured after 2026-09-17 -- which is how a `carrier-instant`
// population (stored ring <= 1s, derived 1s) reported a 68s ring and flipped
// the verdict to `connected-timestamp`.

test('P-11 era: the MASKED external leg wins over the (unknown) leg beside it', function () {
  // Post-P-11: initials carry the talk, so the external ring is small and
  // agrees with a stored ring <= 1s. The other leg's 300s is a residual.
  const j = JSON.stringify([
    { name: '(unknown)', kind: 'leg', secs: 300 },
    { name: 'A.P.', kind: 'answer', secs: 240, talk: 239 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 1,
    'the masked external leg, not the 300s residual -- order in the blob must not matter');
});

test("P-11 era: '(external caller)' counts too -- it is the mask declining, not a different leg", function () {
  const j = JSON.stringify([
    { name: '(external caller)', kind: 'answer', secs: 50, talk: 20 },
    { name: '(unknown)', kind: 'leg', secs: 400 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 30);
});

test('PRE-P-11 era: with no masked leg, the first (unknown) is still the external one', function () {
  const j = JSON.stringify([
    { name: '(unknown)', kind: 'answer', secs: 45, talk: 18 },
    { name: '(unknown)', kind: 'leg', secs: 80 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 27, 'the pre-P-11 fallback must survive for history');
});

test('an internal agent CNAM is never the external leg in either era', function () {
  // 'Ann Agent' is class `other`: a real internal name, not a mask. It must
  // not be mistaken for the external party, or a dept would read its own
  // agent's leg as the customer's ring.
  const j = JSON.stringify([
    { name: 'Ann Agent', kind: 'answer', secs: 900, talk: 10 },
    { name: 'A.P.', kind: 'answer', secs: 60, talk: 55 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), 5, 'the masked leg, not the internal agent');
  // ...and with no masked leg at all, `other` still does not qualify.
  assert.equal(h.ctx.obInstantDerivedRing_(JSON.stringify([
    { name: 'Ann Agent', kind: 'answer', secs: 900, talk: 10 }])), null);
});

// ── "Connected" is DEFINED everywhere it appears (owner ruling 2026-09-23) ──
// A labelled listening audit found that the phone records report a person, a
// voicemail greeting and a phone menu identically, so no stored field can say
// who answered. The owner kept the word "Connected" but required it defined on
// every surface, and required the audit's figures to stay OUT of reporting.
const DD_ = path_.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
function readDD_(f) { return fs_.readFileSync(path_.join(DD_, f), 'utf8'); }

test('connected: one client definition names voicemail and carries NO audit figure', function () {
  const core = readDD_('script-1-core.html');
  const m = core.match(/var OB_CONNECTED_DEF_ = ([\s\S]*?);\n/);
  assert.ok(m, 'OB_CONNECTED_DEF_ must exist in script-1-core');
  const def = m[1];
  assert.match(def, /voicemail/);
  assert.match(def, /phone menu/);
  assert.doesNotMatch(def, /\d/,
    'no number may ride this definition -- audit figures stay out of manager reporting');
});

test('connected: every outbound surface uses the definition, and "Actually reached" is gone', function () {
  const nav = readDD_('script-4-nav.html');
  ['connected', 'ob connected', 'connect %', 'callbacks connected'].forEach(function (k) {
    assert.ok(nav.indexOf("g['" + k + "']") >= 0, 'glossary must define "' + k + '"');
  });
  const esc = readDD_('script-10-escalations.html');
  assert.equal((esc.match(/title="' \+ escapeHtml\(OB_CONNECTED_DEF_\) \+ '">Connected<\/span>/g) || []).length, 2,
    'both Connected chips (Caller Lookup + agent-day) carry the definition');
  assert.match(readDD_('script-5-dept.html'), /escapeHtml\(OB_CONNECTED_DEF_\)/,
    'the call-path head defines it too');
  // The claim the data cannot back, removed from every surface that showed it.
  // (Matched as a RENDERED string -- a code comment recording the old label
  // is history, not a surface.)
  assert.doesNotMatch(readDD_('script-9-inbound-direct.html'), /'Actually reached'/,
    'the callback tile must not say "Actually reached"');
  assert.doesNotMatch(readDD_('dashboard.html'), /Actually reached/);
  assert.doesNotMatch(OB_SRC, /inboundEmailKpiRow_\('Actually reached'/);
  assert.doesNotMatch(OB_SRC, /“Actually reached”/);
  // And the callback caption + email footer both say it is an upper bound.
  assert.match(readDD_('dashboard.html'), /upper bound on callers actually reached/);
  assert.match(OB_SRC, /upper bound on callers '\s*\n\s*\+ 'actually reached/);
});

// ── The TALK-time test: pre-registered rule, talk-stratified sample ───────
// Run "Review 20260922-1313" found talk 8-79 s -> machine at 92% balanced
// accuracy, but FITTED to the rows it scored and with no person call under
// 62 s in the sample. These pin the out-of-sample test that answers it.

test('talk: the rule is PRE-REGISTERED -- editing it after a run is refitting', function () {
  // If this fails, you changed the rule. Do not update the numbers here to
  // match: a new hypothesis needs its own constant AND a fresh sample, or the
  // talk run stops being a test of anything.
  const R = h.ctx.OB_REVIEW_TALK_RULE_;
  assert.equal(R.lo, 8);
  assert.equal(R.hi, 79);
  assert.equal(R.registered, '2026-09-23');
});

test('talk: the strata TILE 1..inf with no gap, and each SQL matches its range', function () {
  const bands = h.ctx.OB_REVIEW_TALK_STRATA_
    .map(function (st) { return { id: st.id, lo: st.talk[0], hi: st.talk[1], sql: st.sql }; })
    .sort(function (a, b) { return a.lo - b.lo; });
  assert.equal(bands[0].lo, 1, 'connected implies talk > 0, so the first band starts at 1');
  assert.equal(bands[bands.length - 1].hi, null, 'the last band must be open-ended');
  for (let i = 1; i < bands.length; i++) {
    assert.equal(bands[i].lo, bands[i - 1].hi + 1,
      'gap or overlap between ' + bands[i - 1].id + ' and ' + bands[i].id);
  }
  bands.forEach(function (b) {
    assert.match(b.sql, /^connected AND /, b.id + ' must sample CONNECTED rows only');
    assert.ok(b.hi === null ? b.sql.indexOf('talk_seconds >= ' + b.lo) >= 0
      : b.sql.indexOf('BETWEEN ' + b.lo + ' AND ' + b.hi) >= 0, b.id + ' sql/range drift: ' + b.sql);
  });
  // The rule's edges are band edges, so every band sits wholly in or out of it.
  const R = h.ctx.OB_REVIEW_TALK_RULE_;
  assert.ok(bands.some(function (b) { return b.lo === R.lo; }), 'a band must start at the rule\'s lo');
  assert.ok(bands.some(function (b) { return b.hi === R.hi; }), 'a band must end at the rule\'s hi');
  // No talk stratum id may collide with a ring one: the scorer tells the two
  // run types apart by id.
  const ringIds = h.ctx.OB_REVIEW_STRATA_.map(function (st) { return st.id; });
  bands.forEach(function (b) { assert.equal(ringIds.indexOf(b.id), -1, b.id + ' collides'); });
});

test('talk: the verdict applies the rule AS-IS, and names both ways to fail', function () {
  const many = function (v, n) { return Array.from({ length: n }, function () { return v; }); };
  // Holds: machines inside 8-79, people outside.
  const ok = h.ctx.obReviewTalkRuleVerdict_({
    voicemail: { talk: many(40, 18) }, ivr: { talk: many(30, 2) }, human: { talk: many(150, 20) },
  });
  assert.equal(ok.verdict, 'validated');
  assert.match(ok.reason, /NOT refitted/);
  assert.match(ok.reason, /Still research/);
  // Fails on the blind spot: people who hung up fast sit inside the rule.
  const blind = h.ctx.obReviewTalkRuleVerdict_({
    voicemail: { talk: many(40, 20) }, human: { talk: many(20, 14).concat(many(150, 6)) },
  });
  assert.equal(blind.verdict, 'refuted');
  assert.match(blind.reason, /calls too many people machines/);
  assert.equal(blind.fastHangupPeople, 14);
  assert.match(blind.reason, /14 person call\(s\) at 30 s or under/);
  // Fails the other way: long messages outside the rule.
  const longVm = h.ctx.obReviewTalkRuleVerdict_({
    voicemail: { talk: many(100, 16).concat(many(40, 4)) }, human: { talk: many(150, 20) },
  });
  assert.equal(longVm.verdict, 'refuted');
  assert.match(longVm.reason, /misses too many machines/);
  assert.equal(longVm.longMachines, 16);
  // Too few in a class is a count, never a verdict.
  const thin = h.ctx.obReviewTalkRuleVerdict_({ voicemail: { talk: many(40, 20) }, human: { talk: [150] } });
  assert.equal(thin.verdict, 'inconclusive');
  assert.match(thin.reason, /have 1 \/ 20/);
  // In between: an interval spanning the bar asks for more of THIS rule.
  const mid = h.ctx.obReviewTalkRuleVerdict_({
    voicemail: { talk: many(40, 8).concat(many(100, 2)) }, human: { talk: many(150, 10) },
  });
  assert.equal(mid.verdict, 'inconclusive');
  assert.match(mid.reason, /never a new window fitted to these rows/);
});

test('talk: the entry point is admin-gated, and a talk run is scored ONLY by the rule', function () {
  const entry = OB_SRC.slice(OB_SRC.indexOf('function sampleOutboundCallsForReviewByTalk'));
  assert.match(entry, /^function sampleOutboundCallsForReviewByTalk\(\) \{\n  assertAdmin_\(\);\n  return obReviewSample_\(OB_REVIEW_TALK_STRATA_, 'talk'\);/);
  const ring = OB_SRC.slice(OB_SRC.indexOf('function sampleOutboundCallsForReview()'));
  assert.match(ring, /^function sampleOutboundCallsForReview\(\) \{\n  assertAdmin_\(\);\n  return obReviewSample_\(OB_REVIEW_STRATA_, 'ring'\);/);
  const scorer = OB_SRC.slice(OB_SRC.indexOf('function scoreOutboundReviewSample'));
  const branch = scorer.slice(scorer.indexOf('if (isTalkRun)'), scorer.indexOf('var verdict = obReviewVerdict_(tally);'));
  assert.ok(branch.indexOf('obReviewTalkRuleVerdict_(tally.byLabel)') >= 0, 'the rule decides a talk run');
  assert.ok(branch.indexOf('exploratoryRefit: talk.separation') >= 0,
    'the refit is carried only as EXPLORATORY context');
  assert.ok(branch.indexOf('talk.separation.reason') < 0,
    'the refit window must never be quoted as a talk run\'s result');
});

// ── PC-12 (owner ruling 2026-10-02): a parent dept's view covers its sub-queues
// The callback denominator (inboundQueuesForDept_) already rolls the child
// queues in; the agent table now covers the child rosters too, grouped.
const OB_AGENT_ = function (agent, total) {
  return { agent: agent, ob_total: total, ob_connected: 1, ob_unconn_brief: 0, ob_unconn_real: 0, ob_talk_sec: 60, attempts: total };
};

test('PC-12: a parent view keeps parent + sub-queue rosters, tags each row, and the parent wins a crossover', function () {
  const out = h.call('outboundShapeReport_',
    { from: 'a', to: 'b', dept: 'Sales', companyView: false, scopeDepts: ['Sales', 'PAP'] },
    { agents: [OB_AGENT_('Ann', 5), OB_AGENT_('Bob', 3), OB_AGENT_('Cat', 9), OB_AGENT_('Dee', 2)] },
    { Ann: ['Sales'], Bob: ['PAP'], Cat: ['Other'], Dee: ['PAP', 'Sales'] });
  const byName = {};
  out.agents.forEach(function (a) { byName[a.agent] = a.scopeDept; });
  assert.deepEqual(JSON.parse(JSON.stringify(byName)), { Ann: 'Sales', Bob: 'PAP', Dee: 'Sales' });
  assert.equal(out.meta.offRosterAgents, 1, 'Cat is off every in-scope roster');
  assert.equal(out.kpis.obTotal, 10, 'KPIs sum exactly the rows shown, each agent once');
  assert.deepEqual(Array.from(out.meta.scopeDepts), ['Sales', 'PAP']);
});

test('PC-12: a scope without the list keeps the own-roster rule; the company view tags nothing', function () {
  const legacy = h.call('outboundShapeReport_',
    { from: 'a', to: 'b', dept: 'Sales', companyView: false },
    { agents: [OB_AGENT_('Ann', 5), OB_AGENT_('Bob', 3)] }, { Ann: ['Sales'], Bob: ['PAP'] });
  assert.deepEqual(Array.from(legacy.agents.map(function (a) { return a.agent; })), ['Ann']);
  const company = h.call('outboundShapeReport_',
    { from: 'a', to: 'b', dept: '', companyView: true },
    { agents: [OB_AGENT_('Ann', 5)] }, { Ann: ['Sales'] });
  assert.equal(company.agents[0].scopeDept, null);
  assert.equal(company.meta.scopeDepts.length, 0);
});

test('PC-12: outboundScopeDepts_ uses the callback denominator\'s own child map (inboundChildDepts_)', function () {
  const saved = h.ctx.getOverviewParentMap_;
  h.ctx.getOverviewParentMap_ = function () { return { PAP: 'Sales', Spanish: 'CSR', Sales: 'Sales' }; };
  try {
    assert.deepEqual(Array.from(h.call('outboundScopeDepts_', 'Sales')), ['Sales', 'PAP'], 'self-edge ignored');
    assert.deepEqual(Array.from(h.call('outboundScopeDepts_', 'Billing')), ['Billing']);
    assert.deepEqual(Array.from(h.call('outboundScopeDepts_', '')), []);
  } finally { h.ctx.getOverviewParentMap_ = saved; }
});

// ── CE-3: direct lines ──────────────────────────────────────────────────────

const DL_EVENTS_ = {
  dlCounts: [
    { disp: 'missed', anon: false, who: 'Ann', n: 5 },
    { disp: 'abandoned', anon: true, who: 'Ann', n: 1 },
  ],
  dlAb: [
    [1, '2026-08-18', '08:00:00', 'd1', 'Ann'], [1, '2026-08-18', '09:00:00', 'd1b', 'Ann'],   // called back by Ann
    [2, '2026-08-18', '20:00:00', 'd2', 'Ann'],                                                // after hours, none
    [4, '2026-08-17', '10:00:00', 'd4', 'Ann'], [4, '2026-08-18', '11:00:00', 'd4b', 'Ann'],   // repeat, none
  ],
  dlOb: [[1, '2026-08-18', '10:00:00', 'o1', 'Ann', true]],
  dlAns: [],
};

function installDl_() {
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  h.ctx.buildDeptsByAgent_ = function () { return ROSTER_; };
  h.ctx.isCompanyHoliday_ = function () { return false; };
  h.state.cache.clear();
}

test('CE-3: getOutboundDirectCallbacks -- the dept’s line owners only, work / after hours apart, cached', function () {
  installDl_();
  const conn = makeSeqConn_([JSON.stringify(DL_EVENTS_)]);
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  const out = JSON.parse(JSON.stringify(h.call('getOutboundDirectCallbacks',
    { from: '2026-08-17', to: '2026-08-18', department: 'CSR' })));
  const sql = conn.sql[0];
  assert.match(sql, /^WITH dl_ab AS \(/);
  assert.match(sql, /c\.disposition IN \('missed', 'abandoned'\)/, 'unanswered: rang out / voicemail AND hung up');
  assert.match(sql, /COALESCE\(trim\(c\.entry_queue\),''\) = '' AND COALESCE\(trim\(c\.first_agent\),''\) <> ''/,
    'rang a PERSON first: no queue, a first agent');
  assert.match(sql, /trim\(c\.first_agent\) IN \('Ann', 'Casey'\)/, 'the dept view narrows to its line owners IN SQL');
  assert.doesNotMatch(sql, /c\.call_start (IS NULL OR|>=)/, 'ALL hours are read; the split happens on the server');
  (sql.match(/json_build_array\([^)]*\)/g) || []).forEach(function (arr) {
    assert.ok(!/\bh\b|caller_hash|callee_hash/.test(arr), 'no hash in ' + arr);
  });
  assert.deepEqual(out.counts, { calls: 6, anonymous: 1, trackable: 5, missed: 5, abandoned: 1, voicemailBox: 0, unownedLines: 0, misdials: 0 });
  // FO-1: the misdial flag -- read through to_jsonb (works before the column
  // exists), kept out of the caller keys and the attempts, still counted.
  assert.match(sql, /COALESCE\(\(to_jsonb\(c\) ->> 'first_ring_seconds'\)::int < 8, FALSE\) AS mis/);
  assert.doesNotMatch(sql, /c\.first_ring_seconds/);
  assert.match(sql, /SELECT DISTINCT h FROM dl_ab WHERE h IS NOT NULL AND NOT mis/);
  assert.match(sql, /JOIN dl_k k ON k\.h = a\.h WHERE NOT a\.mis\)/);
  // B1/PC-1: the counts are the window's own calls; the edge attempts only feed the engine.
  assert.match(sql, /SELECT disp, \(h IS NULL\) AS anon, who, mis, count\(\*\) AS n FROM dl_ab WHERE inw GROUP BY 1, 2, 3, 4/);
  assert.match(sql, /\(c\.call_date BETWEEN '2026-08-17'::date AND '2026-08-18'::date\) AS inw/);
  assert.match(sql, /c\.call_date BETWEEN '2026-08-14'::date AND '2026-08-21'::date/, 'attempts read one window either side');
  assert.equal(out.meta.misdialSec, 8);
  assert.deepEqual([out.all.episodes, out.all.own, out.all.ownByPerson, out.all.none], [3, 1, 1, 2]);
  assert.deepEqual([out.work.episodes, out.after.episodes], [2, 1], 'k2 first tried at 20:00 PST');
  // DL-R1: the breakdown by department and line owner, on the same base.
  assert.deepEqual(out.byDept.map(function (d) { return [d.name, d.episodes, d.none, d.own]; }), [['CSR', 3, 2, 1]]);
  assert.deepEqual(out.byDept[0].people.map(function (p) { return [p.name, p.episodes, p.none, p.voicemailBox]; }),
    [['Ann', 3, 2, false]]);
  assert.equal(out.after.medianFromOpenSec, null, 'the after-hours caller was never called back');
  assert.equal(out.meta.cacheHit, false);
  // Cached on the freshness tag (+ roster): a second call does not touch Neon.
  h.ctx.getDashboardNeonConn_ = function () { throw new Error('should be cached'); };
  const again = h.call('getOutboundDirectCallbacks', { from: '2026-08-17', to: '2026-08-18', department: 'CSR' });
  assert.equal(again.meta.cacheHit, true);
  // Company view: every line.
  const conn2 = makeSeqConn_([JSON.stringify(DL_EVENTS_)]);
  h.ctx.getDashboardNeonConn_ = function () { return conn2; };
  h.call('getOutboundDirectCallbacks', { from: '2026-08-17', to: '2026-08-18', department: 'ALL' });
  assert.doesNotMatch(conn2.sql[0], /first_agent\) IN \(/);
  // Unavailable is never cached and never a zero.
  h.state.cache.clear();
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  assert.equal(h.call('getOutboundDirectCallbacks', { from: '2026-08-17', to: '2026-08-18', department: 'CSR' })
    .meta.available, false);
  assert.equal(h.state.cache.size, 0);
  // The 6c gate.
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  const gateWas = h.ctx.OUTBOUND_VETTING_GATE_;
  h.ctx.OUTBOUND_VETTING_GATE_ = true;   // the HELD state (released 2026-12-02; the gated path stays pinned)
  try {
    assert.throws(function () { h.call('getOutboundDirectCallbacks', { from: '2026-08-17', to: '2026-08-18' }); },
      /admin-only while it is being vetted/);
  } finally { h.ctx.OUTBOUND_VETTING_GATE_ = gateWas; }
  h.state.testUser = null;
});

test('CE-3: getOutboundDirectRepeats lists 2+-attempt episodes nobody called back -- lines, owners, hours, no identity', function () {
  installDl_();
  const detail = JSON.stringify([
    Object.assign(uncalledRow_('d4', '2026-08-17'), { disposition: 'missed', abandon_stage: null, wait_seconds: null }),
    Object.assign(uncalledRow_('d4b', '2026-08-18'), { disposition: 'abandoned' })]);
  const conn = makeSeqConn_([JSON.stringify(DL_EVENTS_), detail]);
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  const out = JSON.parse(JSON.stringify(h.call('getOutboundDirectRepeats',
    { from: '2026-08-17', to: '2026-08-18', department: 'CSR' })));
  assert.match(conn.sql[0], /o\.call_date BETWEEN '2026-08-14'::date AND '2026-09-07'::date/,
    'dials read past the window for the late tags (B1/PC-1: + the edges)');
  assert.match(conn.sql[1], /\(c\.call_date, c\.call_id\) IN \(\('2026-08-17'::date, 'd4'\), \('2026-08-18'::date, 'd4b'\)\)/,
    'k2 tried once and k1 was called back: only k4 is a repeat unreturned caller');
  assert.ok(!/caller_hash|"k"/.test(JSON.stringify(out)));
  assert.equal(out.meta.episodes, 1);
  const ep = out.episodes[0];
  assert.deepEqual([ep.firstIso, ep.lastIso, ep.team, ep.voicemail], ['2026-08-17', '2026-08-18', 'CSR', false]);
  assert.deepEqual(ep.lines, ['Ann']);
  assert.deepEqual(ep.attempts.map(function (a) { return [a.callId, a.owner, a.disposition, a.afterHours]; }),
    [['d4', 'Ann', 'missed', false], ['d4b', 'Ann', 'abandoned', false]]);
  assert.deepEqual(ep.late, { calledBack: null, gotThrough: null });
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  assert.equal(h.call('getOutboundDirectRepeats', { from: '2026-08-17', to: '2026-08-18', department: 'CSR' })
    .meta.available, false);
});

test('DL-R1: getOutboundDirectRepeats for ONE line owner lists every unreturned caller (1+ attempts)', function () {
  installDl_();
  const detail = JSON.stringify([
    Object.assign(uncalledRow_('d2', '2026-08-18'), { disposition: 'missed', abandon_stage: null, wait_seconds: null }),
    Object.assign(uncalledRow_('d4', '2026-08-17'), { disposition: 'missed', abandon_stage: null, wait_seconds: null }),
    Object.assign(uncalledRow_('d4b', '2026-08-18'), { disposition: 'abandoned' })]);
  const conn = makeSeqConn_([JSON.stringify(DL_EVENTS_), detail]);
  h.ctx.getDashboardNeonConn_ = function () { return conn; };
  const out = JSON.parse(JSON.stringify(h.call('getOutboundDirectRepeats',
    { from: '2026-08-17', to: '2026-08-18', department: 'CSR', owner: '  Ann ', minAttempts: 1 })));
  assert.deepEqual([out.meta.owner, out.meta.minAttempts, out.meta.episodes], ['Ann', 1, 2],
    'k2 (one attempt, after hours) and k4 (two); k1 was called back');
  assert.deepEqual(out.episodes.map(function (ep) { return ep.attempts.length; }).sort(), [1, 2]);
  // Another owner's name matches nothing; an absent minAttempts keeps the 2+ list.
  const conn2 = makeSeqConn_([JSON.stringify(DL_EVENTS_), '[]']);
  h.ctx.getDashboardNeonConn_ = function () { return conn2; };
  const none = h.call('getOutboundDirectRepeats', { from: '2026-08-17', to: '2026-08-18', department: 'CSR', owner: 'Casey', minAttempts: 1 });
  assert.equal(none.meta.episodes, 0);
  const conn3 = makeSeqConn_([JSON.stringify(DL_EVENTS_), detail]);
  h.ctx.getDashboardNeonConn_ = function () { return conn3; };
  const rep = h.call('getOutboundDirectRepeats', { from: '2026-08-17', to: '2026-08-18', department: 'CSR', minAttempts: 5 });
  assert.deepEqual([rep.meta.minAttempts, rep.meta.owner, rep.meta.episodes], [2, null, 1], 'only 1 or the default 2');
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  h.state.testUser = null;
});

// OXT-1: the ring probes measure the call's OWN external leg -- an appended
// consult / attempt (`transfer:true`, a blank internal name reads '(unknown)')
// is never taken for it.
test('OXT-1: the ring probes skip appended transfer events', function () {
  const j = JSON.stringify([
    { t: '09:00:00', name: 'Ann', kind: 'answer', talk: 0 },
    { t: '09:02:00', name: '(unknown)', kind: 'leg', missed: true, transfer: true, secs: 30 },
  ]);
  assert.equal(h.ctx.obInstantDerivedRing_(j), null, 'the appended (unknown) is not the external leg');
  const scores = h.ctx.obJourneyMarkerScores_([JSON.parse(j)]);
  assert.equal(scores.classEvents.unknown, 0);
  assert.equal(scores.rowsWithClass.other, 1);
});

// ── GCA-1 / GCA-2 / GCA-5 (broad-scan 2026-11-09, Batch 6) ─────────────────

test('GCA-1: the company payload carries every abandon (abandonedTotalAll) beside the CBX-1 figure', function () {
  const origEx = h.ctx.OB_CB_COMPANY_EXCLUDED_DEPTS_;
  h.ctx.OB_CB_COMPANY_EXCLUDED_DEPTS_ = ['CSR'];
  try {
    const counts = [{ w: 'cur', kind: 'queue', anon: false, q: 'a_q_csr', n: 23 },
                    { w: 'cur', kind: 'queue', anon: false, q: 'a_q_sales', n: 7 },
                    { w: 'pri', kind: 'queue', anon: false, q: 'a_q_sales', n: 99 }];
    const cbDept = { ownersOf: { a_q_csr: ['CSR'], a_q_sales: ['Sales'] }, parentOf: {}, childrenOf: {} };
    const co = h.call('outboundShapeReport_', { from: '2026-08-01', to: '2026-08-19', dept: '', companyView: true },
      { agents: [], cbCounts: counts, cbAb: [], cbOb: [], cbAns: [] }, ROSTER_, cbDept, null);
    assert.equal(co.callback.abandonedTotal, 7, 'CBX-1: CSR\'s callers are out of the company figure');
    assert.equal(co.callback.abandonedTotalAll, 30, 'the Inbound report\'s population: every abandon in the window');
    const dept = h.call('outboundShapeReport_', { from: '2026-08-01', to: '2026-08-19', dept: 'CSR', companyView: false },
      { agents: [], cbCounts: [counts[0]], cbAb: [], cbOb: [], cbAns: [] }, ROSTER_, cbDept, null);
    assert.equal(dept.callback.abandonedTotal, 23);
    assert.equal(dept.callback.abandonedTotalAll, undefined, 'a department view has no exclusion to undo');
  } finally { h.ctx.OB_CB_COMPANY_EXCLUDED_DEPTS_ = origEx; }
});

test('GCA-1 / SIG-3: the vetting check compares like for like -- the whole population, each side as its report serves it', function () {
  const conn = makeVetConn_(VET_PAIRS_);
  installVetStubs_(7, 30, conn);
  // The company payload after CBX-1: 7 without CSR, 30 in all.
  h.ctx.computeOutboundReport_ = function () {
    return { meta: { available: true }, callback: { abandonedTotal: 7, abandonedTotalAll: 30 } };
  };
  // Read the per-execution switch directly: a nested h.call would reset it
  // (the harness restores every *MEMO* global per call).
  const seen = [];
  h.ctx.computeInboundReport_ = function () {
    seen.push(['inbound', h.ctx.EXCEPTION_INCLUDE_MEMO_]);
    return { meta: { available: true }, kpis: { abandoned: 30 } };
  };
  h.ctx.getDashboardNeonConn_ = function () { seen.push(['after', h.ctx.EXCEPTION_INCLUDE_MEMO_]); return conn; };
  try {
    const out = JSON.parse(JSON.stringify(h.call('runOutboundVettingCheck')));
    assert.match(out.result, /^ok parity 30 abandons/, 'was: MISMATCH parity: outbound=7 vs inbound=30 ... do NOT un-gate');
    // SIG-3 (cycle 262, scan F48): EXC-3 took exception days out of the callback
    // counts, so including them on the Inbound side alone made every window
    // with an exception day read MISMATCH.
    assert.deepEqual(seen, [['inbound', false], ['after', false]], 'no include override on either side');
    // A real disagreement is still a MISMATCH.
    h.ctx.computeInboundReport_ = function () { return { meta: { available: true }, kpis: { abandoned: 29 } }; };
    assert.match(h.call('runOutboundVettingCheck').result, /^MISMATCH parity: outbound=30 vs inbound=29/);
    // An older payload shape (no abandonedTotalAll) falls back to abandonedTotal.
    installVetStubs_(25, 25, makeVetConn_(VET_PAIRS_));
    assert.match(h.call('runOutboundVettingCheck').result, /^ok parity 25 abandons/);
  } finally { restoreVetStubs_(); }
});

test('GCA-2: an outbound payload behind the DQE anchor is cached briefly, not for 6 h', function () {
  const realLatest = h.ctx.getLatestDataDate;
  try {
    h.ctx.getLatestDataDate = function () { return '2026-08-19'; };
    assert.equal(h.call('obCacheTtlFor_', '2026-08-18'), 600, 'the capture has not reached the anchored date');
    assert.equal(h.call('obCacheTtlFor_', '2026-08-19'), 6 * 3600);
    assert.equal(h.call('obCacheTtlFor_', '2026-08-20'), 6 * 3600);
    assert.equal(h.call('obCacheTtlFor_', null), 6 * 3600, 'an unknown through-date keeps the full tier, as before');
    h.ctx.getLatestDataDate = function () { throw new Error('not signed in'); };
    assert.equal(h.call('obCacheTtlFor_', '2026-08-18'), 6 * 3600, 'an unreadable anchor never shortens the cache');

    // End to end: the report's own put.
    const run = function (through) {
      h.state.cache.clear();
      Object.keys(h.state.cacheTtls).forEach(function (k) { delete h.state.cacheTtls[k]; });
      h.ctx.getLatestDataDate = function () { return '2026-08-19'; };
      h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
      h.ctx.getDashboardNeonConn_ = function () { return makeConn_(JSON.stringify(Object.assign({}, BLOB_, { cbThrough: through }))); };
      h.ctx.buildDeptsByAgent_ = function () { return ROSTER_; };
      h.call('getOutboundReport', { from: '2026-08-01', to: '2026-08-19', department: 'CSR' });
      const keys = Object.keys(h.state.cacheTtls).filter(function (k) { return /^outboundReport:v\d+:CSR:/.test(k); });
      assert.equal(keys.length, 1);
      return h.state.cacheTtls[keys[0]];
    };
    assert.equal(run('2026-08-18'), 600);
    assert.equal(run('2026-08-19'), 6 * 3600);
  } finally {
    h.ctx.getLatestDataDate = realLatest;
    h.state.testUser = null;
    h.state.cache.clear();
  }
  // The other two outbound keys use the same rule.
  assert.match(OB_SRC_EARLY_, /cache\.put\(key, JSON\.stringify\(out\), obCacheTtlFor_\(out\.meta\.dataThrough\)\);/);
  assert.match(OB_SRC_EARLY_, /cache\.put\(key, JSON\.stringify\(out\), obCacheTtlFor_\(out\.meta\.outboundThrough\)\);/);
  assert.match(OB_SRC_EARLY_, /'through', \(SELECT MAX\(call_date\)::text FROM outbound_calls\)/);
});

test('GCA-5: Callbacks by department is stripped on serve for everyone but an admin, fresh or cached', function () {
  const origGate = h.ctx.OUTBOUND_VETTING_GATE_;
  h.ctx.OUTBOUND_VETTING_GATE_ = false;   // the 6c release: an all-departments manager reaches the company view
  h.state.cache.clear();
  h.ctx.getDashboardNeonConn_ = function () { return makeConn_(JSON.stringify(BLOB_)); };
  h.ctx.buildDeptsByAgent_ = function () { return ROSTER_; };
  const req = { from: '2026-08-01', to: '2026-08-19', department: 'ALL' };
  const admin = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales'] };
  const allMgr = { email: 'all@x.com', role: 'manager', allDepts: true, departments: ['CSR', 'Sales'] };
  try {
    h.state.testUser = allMgr;
    const fresh = h.call('getOutboundReport', req);
    assert.notEqual(fresh.meta.cacheHit, true);
    assert.equal(fresh.callbackByDept, null, 'a fresh compute: not sent to the manager');
    assert.ok(fresh.callback, 'the rest of the company view is theirs to see');
    h.state.testUser = admin;
    const a = h.call('getOutboundReport', req);
    assert.equal(a.meta.cacheHit, true, 'the shared entry the manager\'s request wrote');
    assert.ok(a.callbackByDept && typeof a.callbackByDept === 'object', 'and it still holds the table for an admin');
    h.state.testUser = allMgr;
    const cached = h.call('getOutboundReport', req);
    assert.equal(cached.meta.cacheHit, true);
    assert.equal(cached.callbackByDept, null, 'a cache hit: stripped too');
  } finally {
    h.ctx.OUTBOUND_VETTING_GATE_ = origGate;
    h.state.testUser = null;
    h.state.cache.clear();
  }
});

test('ST4: every vetting run records its verdict for Release readiness; a refused caller records nothing', function () {
  const clear = function () { delete h.state.props.OUTBOUND_VETTING_LAST; delete h.state.props.OUTBOUND_VETTING_LAST_RESULT; };
  clear();
  installVetStubs_(25, 24);
  h.call('runOutboundVettingCheck');
  assert.match(h.state.props.OUTBOUND_VETTING_LAST_RESULT, /^MISMATCH parity/);
  assert.match(h.state.props.OUTBOUND_VETTING_LAST, /^\d{4}-\d{2}-\d{2}T/);
  installVetStubs_(25, 25, makeVetConn_(VET_PAIRS_));
  h.call('runOutboundVettingCheck');
  assert.match(h.state.props.OUTBOUND_VETTING_LAST_RESULT, /^ok parity 25/, 'the newest run replaces the record');
  installVetStubs_(25, 25);
  h.state.props.OUTBOUND_VETTING_FROM = 'last week';
  assert.throws(function () { h.call('runOutboundVettingCheck'); }, /YYYY-MM-DD/);
  assert.match(h.state.props.OUTBOUND_VETTING_LAST_RESULT, /^ERROR: .*YYYY-MM-DD/, 'a throw is recorded, then re-thrown');
  clear();
  installVetStubs_(25, 25);
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  try {
    assert.throws(function () { h.call('runOutboundVettingCheck'); }, /admin/i);
    assert.ok(!('OUTBOUND_VETTING_LAST' in h.state.props), 'a refused caller writes nothing (INV-01)');
  } finally { h.state.testUser = null; }
});
