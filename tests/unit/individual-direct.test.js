'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { deepEqual } = require('node:assert'); // legacy: prototype-agnostic for cross-realm vm values
const { loadGas, DASHBOARD_DIR } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');

// The Individual Report's Direct calls section (IRD-1, IndividualDirect.gs).
// Pinned here: who may read it and for whom, the totals / monthly fold, the
// Neon and sheet routes agreeing, what each source cannot show being SAID
// rather than counted as zero, and nothing about a caller leaving the server.

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'NeonCoverage.gs', 'InsightsReport.gs', 'OutboundReport.gs',
          'DirectCallReport.gs', 'AgentDay.gs', 'IndividualDirect.gs'],
});
const FROM = '2026-06-01', TO = '2026-06-05';   // Monday - Friday

const DAY = function (o) {
  return Object.assign({ ai: 0, fi: 0, bi: 0, ti: 0, ax: 0, fx: 0, bx: 0, tx: 0 }, o);
};
const DATES = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05'];
const HIST = {
  win: [DAY({ agent: 'Anna', ai: 6, fi: 2, bi: 1, ti: 600, ax: 4, fx: 1, bx: 3, tx: 800 })],
  trend: [DAY({ agent: 'Anna', m: '2026-06', ai: 6, fi: 2, bi: 1, ax: 4, fx: 1, bx: 3 }),
          DAY({ agent: 'Anna', m: '2026-05', ai: 1 })],
  dates: DATES, months: ['2026-04', '2026-05', '2026-06'], start: '2026-04-02', max: '2026-06-05',
};
const row = function (o) {
  return Object.assign({ d: '2026-06-02', call_start: '09:05:00', direction: 'in', side: 'int', outcome: 'answered', ring_sec: 5, talk_sec: 60,
    in_window: true, other_name: null, other_ext: null, via: null, dial_in: null, busy_with: null }, o);
};
const CALLS = {
  total: 5, after: 1,
  hours: [{ h: 9, outcome: 'answered', n: 2 }, { h: 9, outcome: 'missed_busy', n: 1 }, { h: 6, outcome: 'missed_free', n: 1 }],
  who: [{ name: 'Ben', ext: '202', direction: 'in', outcome: 'answered', n: 2 }, { name: 'Ben', ext: '202', direction: 'out', outcome: 'connected', n: 3 },
        { name: 'Ben', ext: '202', direction: 'out', outcome: 'not_connected', n: 1 }, { name: null, ext: '777', direction: 'in', outcome: 'missed_free', n: 1 },
        { name: null, ext: null, direction: 'in', outcome: 'missed_busy', n: 1 }],
  rows: [row({ other_name: 'Ben', other_ext: '202' }),
         row({ call_start: '10:00:00', side: 'ext', outcome: 'missed_free', via: 'menu', dial_in: '18005550100' }),
         row({ call_start: '08:00:00', side: 'ext', via: 'straight', dial_in: '12145550123' })],
  dates: DATES, start: '2026-03-18',
};

function conn(opts) {
  opts = opts || {};
  const log = conn.log = [];
  const result = function (j) {
    let n = 0;
    return { next: function () { return n++ === 0; }, getString: function () { return j; }, close: function () {} };
  };
  return {
    closed: 0,
    createStatement: function () {
      return { setQueryTimeout: queryTimeout(function (s) { log.push('timeout ' + s); }), close: function () {},
        executeQuery: function (sql) {
          log.push(sql);
          const isCalls = sql.indexOf('WITH k AS') === 0;
          if (isCalls ? opts.callsFail : opts.histFail) throw new Error('relation is unavailable');
          return result(JSON.stringify(isCalls ? Object.assign({}, CALLS, opts.calls) : Object.assign({}, HIST, opts.hist)));
        } };
    },
    prepareStatement: function (sql) {
      log.push(sql);
      return { setString: function () {}, close: function () {}, executeQuery: function () { return result(JSON.stringify(['18005550100'])); } };
    },
    close: function () { this.closed++; },
  };
}

function install(opts) {
  opts = opts || {};
  h.state.cache.clear();
  h.state.props = opts.props || {};
  h.ctx.resolveUser_ = function () { return opts.user || { role: 'admin', email: 'a@x.com' }; };
  h.ctx.getAllDepartments_ = function () { return ['Alpha', 'Beta']; };
  h.ctx.getRosterForDepartment_ = function (d) { return { names: d === 'Alpha' ? ['Anna', 'Ben'] : ['Cara'] }; };
  h.ctx.isIsoDate_ = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s)); };
  h.ctx.exceptionDaysNoteFor_ = function () { return []; };
  h.ctx.exceptionDayFor_ = function (iso) { return opts.excDay === iso ? { iso: iso } : null; };
  h.ctx.REPORT_PAUSES_MEMO_ = null;
  h.ctx.getCompanyHolidayRanges_ = function () { return []; };
  h.ctx.neonNoteEgress_ = function (n, label) { install.egress.push(label); };
  install.egress = [];
  install.conn = opts.conn === undefined ? conn(opts) : opts.conn;
  h.ctx.getDashboardNeonConn_ = function () { return install.conn; };
  h.ctx.openSpreadsheet_ = function () {
    return { getSheetByName: function () { return null; } };
  };
}
const req = function (o) { return Object.assign({ department: 'Alpha', from: FROM, to: TO, agents: ['Anna'] }, o); };
const get = function (o) { return h.call('getIndividualDirect', req(o)); };

test('IRD-1: one agent -- totals by colleagues / outside / all, busy out of the rate, and the monthly trend', function () {
  install();
  const d = get();
  assert.equal(d.meta.available, true);
  assert.equal(d.meta.fallbackSource, null);
  const a = d.agents[0];
  deepEqual([a.int.answered, a.int.missed, a.int.busy, a.int.rate, a.int.avgTalkSec], [6, 2, 1, 75, 100]);
  deepEqual([a.ext.answered, a.ext.missed, a.ext.busy, a.ext.rate, a.ext.avgTalkSec], [4, 1, 3, 80, 200]);
  deepEqual([a.all.answered, a.all.missed, a.all.busy, a.all.total, a.all.rate], [10, 3, 4, 17, 76.9]);
  // One slot per label; a month nobody has data for is null (no data), a month
  // the agent simply had no calls in is zeros.
  assert.equal(a.trend.length, d.months.length);
  deepEqual(a.trend.slice(-3).map(function (m) { return m && m.int.answered; }), [0, 1, 6]);
  assert.equal(a.trend[a.trend.length - 4], null);
  assert.equal(install.conn.closed, 1, 'the connection is closed');
});

test('IRD-1: the call-by-call half -- CST hours, colleagues both ways, labelled rows', function () {
  install();
  const c = get().calls;
  assert.equal(c.available, true);
  deepEqual([c.total, c.afterHours, c.captureStart, c.days, c.missingDays, c.truncated], [5, 1, '2026-03-18', 5, 0, false]);
  deepEqual(c.hours.map(function (x) { return x.h; }), [8, 9, 10, 11, 12, 13, 14, 15, 16]);
  deepEqual(c.hours[0], { h: 8, answered: 0, missed: 1, busy: 0 });    // 6 PST -> 8 CST
  deepEqual(c.hours[3], { h: 11, answered: 2, missed: 0, busy: 1 });   // 9 PST -> 11 CST
  deepEqual(c.colleagues, [
    { name: 'Ben', answered: 2, missed: 0, busy: 0, called: 4, calledConnected: 3 },
    { name: 'A colleague', answered: 0, missed: 0, busy: 1, called: 0, calledConnected: 0 },
    { name: 'Extension 777', answered: 0, missed: 1, busy: 0, called: 0, calledConnected: 0 }]);
  deepEqual(c.rows.map(function (r) { return [r.date, r.other]; }), [['2026-06-02', 'Ben'],
    ['2026-06-02', 'Outside caller · a main line'], ['2026-06-02', 'Outside caller · their direct line']]);
});

test('IRD-1: more rows than the list holds are cut and SAID, the counts are not', function () {
  const many = [];
  for (let i = 0; i < 301; i++) many.push(row({ other_name: 'Ben' }));
  install({ calls: { rows: many, total: 412 } });
  const c = get().calls;
  deepEqual([c.rows.length, c.truncated, c.total], [300, true, 412]);
});

test('IRD-1: two or more agents read totals and trends only', function () {
  install();
  const d = get({ agents: ['Anna', 'Ben', 'Anna'] });
  deepEqual(d.agents.map(function (a) { return a.name; }), ['Anna', 'Ben']);
  assert.equal(d.agents[1].all.total, 0);
  assert.equal(d.calls, null);
  assert.equal(conn.log.filter(function (s) { return /FROM direct_calls/.test(s); }).length, 0);
});

test('IRD-1: a name off this roster gets no figures and never reaches the query', function () {
  install();
  const d = get({ agents: ['Anna', "Cara' OR 1=1"] });
  deepEqual(d.meta.offRoster, ["Cara' OR 1=1"]);
  deepEqual(d.agents.map(function (a) { return a.name; }), ['Anna']);
  assert.equal(conn.log.join('\n').indexOf('Cara'), -1);
  install();
  const only = get({ agents: ['Cara'] });
  deepEqual([only.agents.length, only.calls, conn.log.length], [0, null, 0]);
});

test('IRD-1: gates -- role, department, release switch, pause, range', function () {
  const mgr = { role: 'manager', email: 'm@x.com', department: 'Alpha', departments: ['Alpha'] };
  install({ user: mgr });
  assert.equal(get().meta.available, true, 'released (#98): a manager reads their own team');
  assert.throws(function () { get({ department: 'Beta', agents: ['Cara'] }); });
  install({ user: { role: 'agent', email: 'g@x.com', department: null, departments: [], agentDept: 'Alpha', agentName: 'Anna' } });
  assert.throws(function () { get(); }, /Not authorized/, 'an agent is not a manager');
  assert.match(fs.readFileSync(path.join(DASHBOARD_DIR, 'IndividualDirect.gs'), 'utf8'), /\n  assertManagerOrAdmin_\(user\);/);
  install({ user: mgr, props: { REPORTS_PAUSED: 'direct' } });
  assert.throws(function () { get(); }, /under construction/);
  assert.equal(conn.log.length, 0, 'a paused viewer reads nothing');
  install({ props: { REPORTS_PAUSED: 'direct' } });
  assert.equal(get().meta.available, true, 'the pause leaves an admin the figures');
  install();
  assert.throws(function () { get({ from: '2020-01-01' }); }, /days/);
  assert.throws(function () { get({ from: TO, to: FROM }); }, /on or before/);
  assert.throws(function () { get({ agents: [] }); }, /at least one agent/);
  const real = h.ctx.directVettingGated_;
  h.ctx.directVettingGated_ = function () { return true; };
  try {
    install({ user: mgr });
    assert.throws(function () { get(); }, /admin-only while it is being vetted/);
  } finally { h.ctx.directVettingGated_ = real; }
});

test('IRD-1: with Neon down the totals come from the sheet (disclosed), exception days out, and the calls say unavailable', function () {
  const real = h.ctx.directCallSheetRows_;
  h.ctx.directCallSheetRows_ = function (from, to) {
    const r = function (date, agent, o) {
      return Object.assign({ date: date, dept: 'Alpha', agent: agent, ibIntAnswered: 0, ibIntMissedFree: 0, ibIntMissedBusy: 0, ibIntTalkSec: 0,
        ibExtAnswered: 0, ibExtMissedFree: 0, ibExtMissedBusy: 0, ibExtTalkSec: 0 }, o);
    };
    return { rows: [r('2026-05-04', 'Anna', { ibIntAnswered: 1 }),
      r('2026-06-01', 'Anna', { ibIntAnswered: 6, ibIntMissedFree: 2, ibIntMissedBusy: 1, ibIntTalkSec: 600 }),
      r('2026-06-02', 'Anna', { ibExtAnswered: 4, ibExtMissedFree: 1, ibExtMissedBusy: 3, ibExtTalkSec: 800 }),
      r('2026-06-03', 'Anna', { ibIntAnswered: 99 }), r('2026-06-01', 'Ben', { ibIntAnswered: 50 })],
      coverageStart: '2026-04-02', maxDate: '2026-06-05',
      present: { '2026-04-02': true, '2026-05-04': true, '2026-06-01': true, '2026-06-02': true, '2026-06-03': true, '2026-06-04': true, '2026-06-05': true } };
  };
  try {
    install({ conn: null, excDay: '2026-06-03' });
    const viaSheet = get();
    assert.equal(viaSheet.meta.fallbackSource, 'sheet');
    deepEqual([viaSheet.calls.available, viaSheet.calls.total], [false, 0]);
    install();
    const viaNeon = get();
    deepEqual(viaSheet.agents, viaNeon.agents, 'both routes fold to the same figures');
    // A failed history READ (not only a failed connection) falls back too.
    install({ histFail: true });
    assert.equal(get().meta.fallbackSource, 'sheet');
  } finally { h.ctx.directCallSheetRows_ = real; }
});

test('IRD-1: neither source readable is "not available", never zeros; a failed call read leaves the totals', function () {
  install({ conn: null });
  const none = get();
  deepEqual([none.meta.available, none.agents.length], [false, 0]);
  install({ callsFail: true });
  const half = get();
  deepEqual([half.meta.available, half.agents[0].all.answered, half.calls.available], [true, 10, false]);
});

test('IRD-1: what the dates do not cover is stated -- later days, gaps, days with totals but no call list', function () {
  install({ hist: { dates: ['2026-06-01', '2026-06-03'], max: '2026-06-03' }, calls: { dates: ['2026-06-03'] } });
  const d = get();
  deepEqual([d.meta.dataThrough, d.meta.clampedTo, d.meta.missingDates, d.meta.missingCount], ['2026-06-03', '2026-06-03', ['2026-06-02'], 1]);
  assert.equal(d.calls.missingDays, 1);
  install({ hist: { dates: [], win: [], max: '2026-05-20' } });
  assert.equal(get().meta.noDataInRange, true);
  // Days before the records begin are the start date, not a list of gaps.
  install({ hist: { dates: ['2026-06-04', '2026-06-05'], start: '2026-06-04' } });
  deepEqual([get().meta.historyStart, get().meta.missingCount], ['2026-06-04', 0]);
});

test('IRD-1: no number, hash, dial-in or call id leaves the server; the reads are bounded and metered', function () {
  install();
  const d = get();
  const text = JSON.stringify(d);
  assert.equal(/18005550100|12145550123|dial_in|dialIn|caller_hash|callId|call_id/.test(text), false, text);
  const sql = conn.log.join('\n');
  assert.equal(/party_hash|other_hash|caller_hash|callee_hash|SELECT \*/.test(sql), false);
  assert.match(sql, /NOT \(c\.direction = 'out' AND c\.side IS DISTINCT FROM 'int'\)/);
  assert.equal(conn.log.filter(function (s) { return s === 'timeout 30'; }).length, 2);
  deepEqual(install.egress, ['direct', 'direct', 'direct']);
});

test('IRD-1: the exception-day step is on every read of the figures', function () {
  const src = fs.readFileSync(path.join(DASHBOARD_DIR, 'IndividualDirect.gs'), 'utf8');
  assert.equal((src.match(/dcExcSql_\(/g) || []).length, 2);
});

// ── The client half (script-6-ir.html), lifted out of the fragment ──────────

const IR = fs.readFileSync(path.join(DASHBOARD_DIR, 'script-6-ir.html'), 'utf8');
function fnSrc(name) {
  const at = IR.indexOf('function ' + name + '(');
  assert.notEqual(at, -1, name + ' is missing');
  let depth = 0;
  for (let i = IR.indexOf('{', at); i < IR.length; i++) {
    if (IR[i] === '{') depth++;
    else if (IR[i] === '}' && --depth === 0) return IR.slice(at, i + 1);
  }
  throw new Error(name + ': unbalanced');
}
function lift(name, scope) {
  const keys = Object.keys(scope);
  // eslint-disable-next-line no-new-func
  return new Function(keys.join(','), fnSrc(name) + '\nreturn ' + name + ';').apply(null, keys.map(function (k) { return scope[k]; }));
}

test('IRD-1: every limit of the figures is written out, and a full window says nothing', function () {
  const notes = lift('irDirectNotes_', { isoDateShort_: function (d) { return d.slice(5); } });
  const m = function (o) {
    return { meta: Object.assign({ department: 'Alpha', from: FROM, to: TO, fallbackSource: null, historyStart: '2026-01-02', dataThrough: TO,
      clampedTo: null, noDataInRange: false, missingDates: [], missingCount: 0, offRoster: [] }, o) };
  };
  deepEqual(notes(m({})), []);
  assert.match(notes(m({ fallbackSource: 'sheet' })).join(), /come from the Direct Call History sheet/);
  assert.match(notes(m({ historyStart: '2026-06-03' })).join(), /start on 06-03, 2026; earlier days are not/);
  assert.match(notes(m({ noDataInRange: true, dataThrough: '2026-05-20' })).join(), /No direct call data for these dates yet — it runs through 05-20, 2026/);
  assert.match(notes(m({ clampedTo: '2026-06-03', dataThrough: '2026-06-03' })).join(), /runs through 06-03, 2026, so later days are not/);
  assert.match(notes(m({ missingDates: ['2026-06-02'], missingCount: 1 })).join(), /1 workday has no direct call records \(06-02\), so the totals leave it out/);
  assert.match(notes(m({ offRoster: ['Cara'] })).join(), /Cara is not on the Alpha roster/);
});

test('IRV-2: the default window is month-to-date of the latest DATA date, so From never passes To', function () {
  const els = { 'ir-from': { value: '' }, 'ir-to': { value: '' } };
  lift('setIrDefaultDates', { $: function (id) { return els[id]; }, latestDqeIso_: '2025-12-31', irDefaultWin_: '',
    irFormWin_: function () { return ''; } })();
  deepEqual([els['ir-from'].value, els['ir-to'].value], ['2025-12-01', '2025-12-31']);
});

test('IRV-3: a named range restored from the last visit is worked out again; custom dates are kept', function () {
  const run = function (prefs) {
    const els = {};
    ['ir-preset', 'ir-from', 'ir-to'].forEach(function (id) { els[id] = { value: '' }; });
    lift('irRestorePrefs_', { $: function (id) { return els[id] || null; }, irPrefsKey_: function () { return 'k'; },
      localStorage: { getItem: function () { return JSON.stringify(prefs); } },
      datePresetRange_: function (p) { return p === 'last30' ? { from: '2026-11-29', to: '2026-12-28' } : null; },
      irSortOrder: '', irActiveChartTab: '', irShowAllCharts: false, irPendingAgentSelection_: null })();
    return [els['ir-from'].value, els['ir-to'].value];
  };
  deepEqual(run({ preset: 'last30', from: '2026-08-01', to: '2026-08-30' }), ['2026-11-29', '2026-12-28']);
  deepEqual(run({ preset: 'custom', from: '2026-08-01', to: '2026-08-30' }), ['2026-08-01', '2026-08-30']);
});

test('IRV: the report reads the department standard, keeps sharp charts, and gates by the allowlist', function () {
  assert.match(IR, /irGoalPct = .*answerStdFor_\(irLastDept_\)\.target/);
  assert.equal(/devicePixelRatio/.test(IR), false);
  const gs = fs.readFileSync(path.join(DASHBOARD_DIR, 'IndividualReport.gs'), 'utf8');
  assert.equal(/if \(user\.role === 'none'\)/.test(gs), false);
  assert.equal(/TEAM_AVG_EXCLUDES|INV-\d/.test((IR.match(/ir-excluded-pill[^\n]*title="[^"]*"/) || [''])[0]), false, 'no code names in a tooltip');
});

test('IRD-1: the mailed agent copy drops the colleague table; a section still loading or failed never prints or exports', function () {
  const b = fnSrc('irBuildCanvas');
  assert.match(b, /forAgent \? ', #ir-direct \.ir-direct-who'/);
  assert.match(b, /getAttribute\('data-state'\) !== 'ok'\) direct\.style\.display = 'none'/);
  assert.match(IR, /\}, !!\(extra && extra\.sendToAgent\)\);/);
  const css = fs.readFileSync(path.join(DASHBOARD_DIR, 'styles.html'), 'utf8');
  assert.match(css, /body\.ir-printing \.ir-direct:not\(\[data-state="ok"\]\)/);
});
