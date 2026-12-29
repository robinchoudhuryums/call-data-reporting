'use strict';

// DirectCallReport.gs (dashboard) -- the Neon-backed per-agent direct-call
// report. The SQL aggregation runs in Neon, so the unit-testable surface is:
// (1) the auth gate (released 2026-12-14, DRL-1: a manager reads their own
// department, another is refused), (2) the
// derived-rate shaping (inbound answer rate EXCLUDES the busy carve-out; ATT
// = talk/answered), and (3) the unavailable/empty fallbacks. A fake JDBC conn
// serves the json_build_object payload the read SQL would return.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'NeonRead.gs', 'DirectCallReport.gs'],
});

// One logical day's aggregate, as the read SQL's json_build_object would emit.
const PAYLOAD = {
  kpis: {
    agents: 2,
    ibAnswered: 30, ibMissedFree: 10, ibMissedBusy: 5, ibTalkSec: 1800,
    obTotal: 12, obConnected: 9, obTalkSec: 900,
  },
  agents: [
    { agent: 'Anna', dept: 'CSR', ib_answered: 20, ib_missed_free: 5, ib_missed_busy: 3,
      ib_talk_sec: 1200, ib_int_answered: 8, ib_ext_answered: 12,
      ob_total: 7, ob_connected: 5, ob_talk_sec: 500, ob_int_total: 3, ob_ext_total: 4 },
    { agent: 'Bob', dept: 'CSR', ib_answered: 10, ib_missed_free: 5, ib_missed_busy: 2,
      ib_talk_sec: 600, ib_int_answered: 4, ib_ext_answered: 6,
      ob_total: 5, ob_connected: 4, ob_talk_sec: 400, ob_int_total: 2, ob_ext_total: 3 },
  ],
};

function rsFor(json) {
  let c = false;
  return { next: function () { if (c) return false; c = true; return true; },
           getString: function () { return json; }, close: function () {} };
}
// D1: the coverage read ('mx' = the last date with data, 'days' = the dates
// with rows) runs first. Default: every date through 2026-06-07 has data, so
// REQ is neither clamped nor gappy.
function allDays(from, to) {
  const out = [];
  for (let d = new Date(from + 'T12:00:00Z'); d <= new Date(to + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}
const FULL_COVERAGE = { mx: '2026-06-07', days: allDays('2026-04-01', '2026-06-07') };
function fakeConn(payload, coverage) {
  return {
    sql: [],
    createStatement: function () {
      const self = this;
      return {
        executeQuery: function (sql) {
          self.sql.push(sql);
          if (sql.indexOf("'mx'") !== -1) return rsFor(JSON.stringify(coverage || FULL_COVERAGE));
          if (sql.indexOf('FROM direct_call_history') !== -1) return rsFor(JSON.stringify(payload));
          throw new Error('Unexpected SQL: ' + sql);
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

function installAdmin(conn) {
  h.state.userEmail = 'admin@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 101'], Sales: ['Carl, 201'] }),
      'Access Control': [['Email', 'Department', 'Notes'], ['manager@x.com', 'CSR', '']],
    },
  });
  if (h.state.cache && h.state.cache.clear) h.state.cache.clear();
  h.ctx.getDashboardNeonConn_ = conn || function () { return fakeConn(PAYLOAD); };
}

const REQ = { from: '2026-06-01', to: '2026-06-07', department: '' };

test('A-1: the agent role is refused by the allowlist, not the vetting message', function () {
  // The agent role's fail-closed shape is neither 'none' nor 'manager'; a
  // role-none denylist passed it to the admin-style dept branch. It must be
  // refused by assertManagerOrAdmin_ BEFORE the temporary vetting throw, so
  // releasing the report (removing that throw) cannot widen it to agents.
  // Real Auth.gs resolution: an agent row + the Phase A flag.
  installAdmin();
  h.state.props.AGENT_ROLE_ENABLED = 'true';
  h.state.spreadsheet.getSheetByName('Access Control')
    .appendRow(['agent@x.com', 'CSR', '', 'agent', 'Anna']);
  if (h.state.cache && h.state.cache.clear) h.state.cache.clear();
  h.state.userEmail = 'agent@x.com';
  assert.throws(function () { h.call('getDirectCallReport', REQ); }, /^Error: Not authorized\.$/);
  assert.throws(function () {
    h.call('getDirectCallReport', Object.assign({}, REQ, { department: 'ALL' }));
  }, /^Error: Not authorized\.$/);
  delete h.state.props.AGENT_ROLE_ENABLED;
});

test('DRL-1 released: a manager reads their own department and is refused another', function () {
  installAdmin();
  h.state.userEmail = 'manager@x.com';   // a CSR manager, not an admin
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.meta.department, 'CSR', 'a blank department resolves to their own');
  assert.equal(out.meta.available, true);
  assert.throws(function () {
    h.call('getDirectCallReport', Object.assign({}, REQ, { department: 'Sales' }));
  }, /Not authorized for this department/);
});

test('validation: from must be on or before to', function () {
  installAdmin();
  assert.throws(function () {
    h.call('getDirectCallReport', { from: '2026-06-09', to: '2026-06-01' });
  }, /on or before/);
});

test('derived rates: answer rate excludes the busy carve-out; ATT = talk/answered', function () {
  installAdmin();
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.meta.available, true);
  // Team answer rate = answered / (answered + missed_free) = 30/40 = 75%.
  // The 5 busy misses are EXCLUDED from the denominator.
  assert.equal(out.kpis.ibAnswerRate, 75);
  assert.equal(out.kpis.ibMissedBusy, 5);
  // Team inbound ATT = 1800 / 30 = 60s.
  assert.equal(out.kpis.ibAttSec, 60);
  // Outbound ATT = 900 / 9 = 100s.
  assert.equal(out.kpis.obAttSec, 100);

  // Per-agent shaping.
  const anna = out.agents.filter(function (a) { return a.agent === 'Anna'; })[0];
  assert.equal(anna.ibAnswerRate, 80);          // 20/(20+5)
  assert.equal(anna.ibAttSec, 60);              // 1200/20
  assert.equal(anna.obAttSec, 100);             // 500/5
  assert.equal(anna.ibIntAnswered, 8);
  assert.equal(anna.ibExtAnswered, 12);
});

test('answer rate is null when there are no in-window inbound rings', function () {
  installAdmin(function () {
    return fakeConn({ kpis: { agents: 1, ibAnswered: 0, ibMissedFree: 0, ibMissedBusy: 0,
      ibTalkSec: 0, obTotal: 3, obConnected: 2, obTalkSec: 120 },
      agents: [{ agent: 'Anna', dept: 'CSR', ib_answered: 0, ib_missed_free: 0, ib_missed_busy: 0,
        ib_talk_sec: 0, ib_int_answered: 0, ib_ext_answered: 0,
        ob_total: 3, ob_connected: 2, ob_talk_sec: 120, ob_int_total: 1, ob_ext_total: 2 }] });
  });
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.kpis.ibAnswerRate, null);
  assert.equal(out.agents[0].ibAnswerRate, null);
  assert.equal(out.agents[0].obAttSec, 60);     // 120/2
});

test('Neon unreachable -> meta.available=false (clean unavailable state)', function () {
  installAdmin(function () { return null; });
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.meta.available, false);
  assert.deepEqual(JSON.parse(JSON.stringify(out.agents)), []);
});

test('v2: kpisPrior + deptsPrior shaped when present; null/[] when absent', function () {
  // Absent (fixture without prior keys) -> defaults, no throw.
  installAdmin();
  const noPrior = h.call('getDirectCallReport', REQ);
  assert.equal(noPrior.kpisPrior, null);
  assert.deepEqual(JSON.parse(JSON.stringify(noPrior.deptsPrior)), []);

  // Present -> derived rate/ATT on the prior block + per-dept rows.
  installAdmin(function () {
    return fakeConn({
      kpis: { agents: 1, ibAnswered: 20, ibMissedFree: 5, ibMissedBusy: 0, ibTalkSec: 400,
        obTotal: 4, obConnected: 3, obTalkSec: 300 },
      agents: [{ agent: 'Anna', dept: 'CSR', ib_answered: 20, ib_missed_free: 5, ib_missed_busy: 0,
        ib_talk_sec: 400, ib_int_answered: 8, ib_ext_answered: 12,
        ob_total: 4, ob_connected: 3, ob_talk_sec: 300, ob_int_total: 2, ob_ext_total: 2 }],
      kpisPrior: { ibAnswered: 15, ibMissedFree: 5, ibMissedBusy: 1, ibTalkSec: 300,
        obTotal: 2, obConnected: 2, obTalkSec: 200 },
      deptsPrior: [{ dept: 'CSR', ib_answered: 15, ib_missed_free: 5, ib_missed_busy: 1, ob_total: 2 }],
    });
  });
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.kpisPrior.ibAnswered, 15);
  assert.equal(out.kpisPrior.ibAnswerRate, 75);   // 15/(15+5)
  assert.equal(out.kpisPrior.ibAttSec, 20);       // 300/15
  assert.equal(out.deptsPrior[0].dept, 'CSR');
  assert.equal(out.deptsPrior[0].ibAnswerRate, 75);
});

// ── D1 (owner 2026-10-21): coverage -- clamp, missing workdays, prior gaps ──

test('D1: an end date past the last imported day is CLAMPED to it, said so, and never cached', function () {
  // REQ ends Sun 06-07; the data stops Fri 06-05 (the not-yet-imported case).
  const conn = fakeConn(PAYLOAD, { mx: '2026-06-05', days: allDays('2026-04-01', '2026-06-05') });
  installAdmin(function () { return conn; });
  const out = h.call('getDirectCallReport', { from: '2026-06-01', to: '2026-06-09', department: '' });
  assert.equal(out.meta.requestedTo, '2026-06-09');
  assert.equal(out.meta.to, '2026-06-05');
  assert.equal(out.meta.clampedTo, true);
  assert.equal(out.meta.dataThrough, '2026-06-05');
  assert.equal(out.meta.missingCount, 0, 'the clamped window has every workday');
  const main = conn.sql.find((s) => s.indexOf("'kpis'") !== -1);
  assert.match(main, /BETWEEN '2026-06-01'::date AND '2026-06-05'::date/, 'the sums read the clamped window');
  assert.ok(!/'2026-06-09'::date/.test(main), 'never the asked end');
  const keys = Array.from(h.state.cache.keys()).filter((k) => /^directCall:/.test(k));
  assert.deepEqual(keys, [], 'a clamped payload is not cached -- tomorrow\'s import must show at once');
});

test('D1: a workday with no rows is listed, and the prior comparison is dropped', function () {
  const days = allDays('2026-04-01', '2026-06-07').filter((d) => d !== '2026-06-03');   // Wed missing
  installAdmin(function () {
    return fakeConn(Object.assign({}, PAYLOAD, { kpisPrior: { ibAnswered: 15, ibMissedFree: 5 }, deptsPrior: [{ dept: 'CSR', ib_answered: 15 }] }),
      { mx: '2026-06-07', days: days });
  });
  const out = h.call('getDirectCallReport', REQ);
  assert.deepEqual(JSON.parse(JSON.stringify(out.meta.missingDates)), ['2026-06-03']);
  assert.equal(out.meta.missingCount, 1);
  assert.equal(out.meta.priorSuppressed, true);
  assert.equal(out.kpisPrior, null, 'a holey window must not meet a whole one');
  assert.deepEqual(Array.from(h.state.cache.keys()).filter((k) => /^directCall:/.test(k)), [], 'nor is a gappy one cached');
  assert.deepEqual(JSON.parse(JSON.stringify(out.deptsPrior)), []);
});

test('D1: weekends and company holidays are never "missing"; a gap in the PRIOR window also drops the chips', function () {
  h.state.props.COMPANY_HOLIDAYS = '2026-06-02';
  const days = allDays('2026-04-01', '2026-06-07').filter((d) => d !== '2026-06-02' && d !== '2026-06-06' && d !== '2026-05-27');
  installAdmin(function () { return fakeConn(Object.assign({}, PAYLOAD, { kpisPrior: { ibAnswered: 15 } }), { mx: '2026-06-07', days: days }); });
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.meta.missingCount, 0, 'Tue 06-02 is a holiday, Sat 06-06 a weekend');
  assert.equal(out.meta.priorMissingCount, 1, 'Wed 05-27 sits in the prior window');
  assert.equal(out.meta.priorSuppressed, true);
  assert.equal(out.kpisPrior, null);
  delete h.state.props.COMPANY_HOLIDAYS;
});

test('D1: no data at all in the window -> an empty payload that says so', function () {
  installAdmin(function () { return fakeConn(PAYLOAD, { mx: '2026-05-15', days: [] }); });
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.meta.noDataInRange, true);
  assert.equal(out.meta.dataThrough, '2026-05-15');
  assert.equal(out.kpis.ibAnswered, 0);
});

test('D1: the internal / external split rides every agent row and the totals', function () {
  let seen = null;
  installAdmin(function () {
    return seen = fakeConn({ kpis: Object.assign({}, PAYLOAD.kpis, { ibIntAnswered: 12, ibExtAnswered: 18, obIntTotal: 5, obExtTotal: 7, obIntConnected: 4, obExtConnected: 5 }),
      agents: [Object.assign({}, PAYLOAD.agents[0], { ib_int_missed_free: 2, ib_ext_missed_free: 3, ob_int_connected: 2, ob_ext_connected: 3 })] });
  });
  const out = JSON.parse(JSON.stringify(h.call('getDirectCallReport', REQ)));
  assert.deepEqual(out.kpis.split.ibAnswered, { int: 12, ext: 18 });
  assert.deepEqual(out.kpis.split.obTotal, { int: 5, ext: 7 });
  assert.deepEqual(out.agents[0].split.ibMissedFree, { int: 2, ext: 3 });
  assert.deepEqual(out.agents[0].split.obConnected, { int: 2, ext: 3 });
  assert.deepEqual(out.agents[0].split.ibAnswered, { int: 8, ext: 12 });
  // The fake returns its fixture whatever the SQL says, so pin the query
  // itself: every split column is selected, per agent AND for the totals.
  const main = seen.sql.find((q) => q.indexOf("'kpis'") !== -1);
  ['ib_int_missed_free', 'ib_ext_missed_free', 'ib_int_missed_busy', 'ib_ext_missed_busy', 'ob_int_connected', 'ob_ext_connected']
    .forEach((c) => assert.match(main, new RegExp('sum\\(' + c + '\\) AS ' + c), c + ' per agent'));
  ['ibIntMissedFree', 'ibExtMissedFree', 'ibIntMissedBusy', 'ibExtMissedBusy', 'obIntTotal', 'obExtTotal', 'obIntConnected', 'obExtConnected']
    .forEach((c) => assert.ok(main.indexOf("'" + c + "'") !== -1, c + ' in the totals'));
});

test('D1: dcMissingWorkdays_ lists at most 60 but counts all', function () {
  const r = h.call('dcMissingWorkdays_', '2026-01-01', '2026-12-31', {}, null);
  assert.equal(r.dates.length, 60);
  assert.ok(r.count > 250);
});

// ── DID-2 (owner 2026-11-06): outside calls split by how they reached the person ──
test('DID-2: the via rows fold onto the totals and each agent; unreadable leaves every split null', function () {
  const J = (x) => JSON.parse(JSON.stringify(x));
  const payload = { meta: {}, kpis: {}, agents: [{ agent: 'Anna', dept: 'CSR' }, { agent: 'Bob', dept: 'CSR' }] };
  h.call('directCallApplyVia_', payload, [
    { agent: 'Anna', dept: 'CSR', cls: 'line', outcome: 'answered', n: 5 },
    { agent: 'Anna', dept: 'CSR', cls: 'line', outcome: 'missed_free', n: 1 },
    { agent: 'Anna', dept: 'CSR', cls: 'main', outcome: 'missed_busy', n: 2 },
    { agent: 'Anna', dept: 'Sales', cls: 'main', outcome: 'answered', n: 9 },   // another dept's row: not Anna/CSR's
    { agent: 'Bob', dept: 'CSR', cls: 'unsplit', outcome: 'answered', n: 3 },
    { agent: 'Bob', dept: 'CSR', cls: 'line', outcome: 'mystery', n: 7 },        // an unknown outcome is ignored
  ]);
  const p = J(payload);
  assert.equal(p.meta.viaAvailable, true);
  assert.deepEqual(p.kpis.via.line, { answered: 5, missedFree: 1, missedBusy: 0 });
  assert.deepEqual(p.kpis.via.main, { answered: 9, missedFree: 0, missedBusy: 2 });
  assert.deepEqual(p.agents[0].via.main, { answered: 0, missedFree: 0, missedBusy: 2 }, 'per (agent, dept), never merged across depts');
  assert.deepEqual(p.agents[1].via.unsplit, { answered: 3, missedFree: 0, missedBusy: 0 });
  const off = { meta: {}, kpis: {}, agents: [{ agent: 'Anna', dept: 'CSR' }] };
  h.call('directCallApplyVia_', off, null);
  assert.deepEqual(J(off), { meta: { viaAvailable: false }, kpis: { via: null }, agents: [{ agent: 'Anna', dept: 'CSR', via: null, lineNumbers: null }] });
});

// ── DID-4 (owner 2026-12-11): which numbers count as a person's direct line ──
test('DID-4: each agent lists the numbers its direct-line calls came in on, busiest first; other classes name none', function () {
  const J = (x) => JSON.parse(JSON.stringify(x));
  const payload = { meta: {}, kpis: {}, agents: [{ agent: 'Anna', dept: 'CSR' }, { agent: 'Bob', dept: 'CSR' }, { agent: 'Anna', dept: 'Sales' }] };
  h.call('directCallApplyVia_', payload, [
    { agent: 'Anna', dept: 'CSR', cls: 'line', outcome: 'answered', num: '13125550101', n: 5 },
    { agent: 'Anna', dept: 'CSR', cls: 'line', outcome: 'missed_free', num: '13125550101', n: 2 },
    { agent: 'Anna', dept: 'CSR', cls: 'line', outcome: 'answered', num: '13125550199', n: 3 },
    { agent: 'Anna', dept: 'CSR', cls: 'main', outcome: 'answered', num: '18005550000', n: 9 },   // a main line is never listed
    { agent: 'Anna', dept: 'Sales', cls: 'line', outcome: 'answered', num: '13125550101', n: 1 },  // per (agent, dept)
    { agent: 'Bob', dept: 'CSR', cls: 'unsplit', outcome: 'answered', num: null, n: 4 },
  ]);
  const p = J(payload);
  assert.deepEqual(p.agents[0].lineNumbers, [{ number: '13125550101', calls: 7 }, { number: '13125550199', calls: 3 }]);
  assert.deepEqual(p.agents[1].lineNumbers, [], 'no direct-line call: an empty list, not null');
  assert.deepEqual(p.agents[2].lineNumbers, [{ number: '13125550101', calls: 1 }]);
  // The numbers add up to the agent's direct-line calls.
  const a = p.agents[0].via.line;
  assert.equal(a.answered + a.missedFree + a.missedBusy, 10);
});

test('DID-4: the Direct Calls CSV ends with the direct-line numbers column', function () {
  const src = fs.readFileSync(path.join(__dirname, '../../apps-script/department-dashboard/script-9-inbound-direct.html'), 'utf8');
  assert.match(src, /'IB ext before the split',\s*'Direct line numbers \(calls\)'\]/);
  assert.match(src, /\(r\.lineNumbers \|\| \[\]\)\.map\(function \(x\) \{ return x\.number \+ ' \(' \+ x\.calls \+ '\)'; \}\)\.join\('; '\)/);
});

test('DID-2: the report reads the split from direct_calls -- work window, outside, inbound -- and a failed read never costs the report', function () {
  // A fake whose via read returns rows.
  const viaRows = [{ agent: 'Anna', dept: 'CSR', cls: 'line', outcome: 'answered', n: 4 }];
  const conn = fakeConn(PAYLOAD);
  const base = conn.createStatement;
  conn.createStatement = function () {
    const st = base.call(conn);
    const q = st.executeQuery;
    st.executeQuery = function (sql) {
      if (sql.indexOf('WITH m AS') === 0) { conn.sql.push(sql); return rsFor(JSON.stringify(viaRows)); }
      return q(sql);
    };
    return st;
  };
  installAdmin(function () { return conn; });
  const res = JSON.parse(JSON.stringify(h.call('getDirectCallReport', REQ)));
  assert.equal(res.meta.viaAvailable, true);
  assert.equal(res.agents.find((a) => a.agent === 'Anna').via.line.answered, 4);
  const sql = conn.sql.find((x) => x.indexOf('WITH m AS') === 0);
  assert.match(sql, /c\.direction = 'in' AND c\.side = 'ext' AND c\.in_window/);
  assert.match(sql, /WHEN j\.via = 'menu' THEN 'main'/);
  assert.match(sql, /CASE WHEN cls = 'line' THEN dial_in END AS num, min\(oh\) FILTER \(WHERE cls = 'line'\) AS ph1, max\(oh\) FILTER \(WHERE cls = 'line'\) AS ph2, count\(\*\) AS n FROM k GROUP BY 1, 2, 3, 4, 5/,
    'DID-4: a direct-line row names its number; CNH-1: with the proof the guard needs');
  assert.match(sql, /j\.dial_in, c\.other_hash AS oh, CASE/, 'the party hash is read server-side only');
  assert.match(sql, /j\.dial_in = ANY\(ARRAY\[\]::text\[\]\) OR j\.dial_in IN \(SELECT n FROM m\)/, 'labelled main lines + every number seen with a menu');
  // RC-2 (broad-scan 2026-11-24, scan F44): a call with no dial-in recorded is
  // unknown, never "their direct line"; both cdr-import columns via to_jsonb.
  assert.match(sql, /WHEN COALESCE\(j\.dial_in, ''\) = '' THEN 'unsplit'/);
  assert.ok(sql.indexOf("WHEN COALESCE(j.dial_in, '') = '' THEN 'unsplit'") < sql.indexOf("ELSE 'line'"), 'decided before the line default');
  assert.match(sql, /CROSS JOIN LATERAL \(SELECT to_jsonb\(c\)->>'via' AS via, to_jsonb\(c\)->>'dial_in' AS dial_in\) j/);
  assert.match(sql, /WITH m AS \(SELECT DISTINCT to_jsonb\(d\)->>'dial_in' AS n FROM direct_calls d WHERE to_jsonb\(d\)->>'via' = 'menu'/);
  assert.doesNotMatch(sql, /\bc\.via\b|\bc\.dial_in\b/, 'never the bare columns (INV-63)');
  // The default fake throws on the via SQL: the report still comes back from Neon, split marked unavailable.
  installAdmin(function () { return fakeConn(PAYLOAD); });
  const res2 = JSON.parse(JSON.stringify(h.call('getDirectCallReport', REQ)));
  assert.equal(res2.meta.available, true);
  assert.ok(!res2.meta.fallbackSource, 'not knocked onto the sheet fallback');
  assert.equal(res2.meta.viaAvailable, false);
  assert.equal(res2.kpis.via, null);
});

// RC-1 (broad-scan 2026-11-24, scan F42): a window wholly past the last day
// with Direct data is never cached at the 6 h tier -- the import filling it in
// must show at once (D1's rule; `noDataInRange` had slipped past it).
test('RC-1: a "no data in range" payload is not cached; the day shows once its rows land', function () {
  installAdmin(function () { return fakeConn(PAYLOAD, { mx: '2026-05-15', days: [] }); });
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.meta.noDataInRange, true);
  assert.equal(Array.from(h.state.cache.keys()).filter(function (k) { return /^directCall:/.test(k); }).length, 0,
    'nothing was cached');
  h.ctx.getDashboardNeonConn_ = function () { return fakeConn(PAYLOAD); };
  const out2 = h.call('getDirectCallReport', REQ);
  assert.equal(out2.meta.cacheHit, false);
  assert.ok(!out2.meta.noDataInRange, 'the landed day is read, not the pinned empty one');
  assert.equal(out2.kpis.ibAnswered, 30);
});

// ── DWC-1 (owner 2026-12-29): who called -- own department vs others ────────
const WHO = [
  // Anna (CSR): answers CSR colleagues, lets Sales ring.
  { agent: 'Anna', dept: 'CSR', side: 'int', caller: 'Bob', outcome: 'answered', n: 9 },
  { agent: 'Anna', dept: 'CSR', side: 'int', caller: 'Bob', outcome: 'missed_free', n: 1 },
  { agent: 'Anna', dept: 'CSR', side: 'int', caller: 'Carl', outcome: 'answered', n: 1 },
  { agent: 'Anna', dept: 'CSR', side: 'int', caller: 'Carl', outcome: 'missed_free', n: 4 },
  { agent: 'Anna', dept: 'CSR', side: 'int', caller: 'Carl', outcome: 'missed_busy', n: 2 },
  { agent: 'Anna', dept: 'CSR', side: 'int', caller: 'Zed Manager', outcome: 'answered', n: 3 },
  { agent: 'Anna', dept: 'CSR', side: 'int', caller: null, outcome: 'missed_free', n: 1 },
  { agent: 'Anna', dept: 'CSR', side: 'ext', caller: null, outcome: 'answered', n: 6 },
  // Bob (CSR): too few calls from Sales to say anything.
  { agent: 'Bob', dept: 'CSR', side: 'int', caller: 'Anna', outcome: 'answered', n: 8 },
  { agent: 'Bob', dept: 'CSR', side: 'int', caller: 'Carl', outcome: 'missed_free', n: 1 },
];
const HOMES = { Anna: ['CSR'], Bob: ['CSR'], Carl: ['Sales'], Both: ['CSR', 'Sales'] };

test('DWC-1: calls split by the caller\'s roster department; an unrostered colleague is unknown, never "another department"', function () {
  const r = JSON.parse(JSON.stringify(h.call('directCallerDeptsFold_', WHO, HOMES)));
  const anna = r.agents[0], bob = r.agents[1];
  assert.deepEqual(anna.own, { answered: 9, missed: 1, busy: 0, rate: 90 });
  assert.deepEqual(anna.other, { answered: 1, missed: 4, busy: 2, rate: 20 }, 'a ring missed on another call is beside the rate, not in it');
  assert.deepEqual(anna.unlisted, { answered: 3, missed: 1, busy: 0, rate: 75 });
  assert.deepEqual(anna.outside, { answered: 6, missed: 0, busy: 0, rate: 100 });
  assert.deepEqual(anna.otherDepts, [{ dept: 'Sales', answered: 1, missed: 4, busy: 2, rate: 20 }]);
  assert.equal(anna.lower, true);
  assert.deepEqual([bob.comparable, bob.lower], [false, false], 'one missed call from Sales is not evidence');
  assert.deepEqual(r.compare, { agents: 1, lower: 1, minCalls: 5, gapPts: 10 });
  assert.deepEqual(r.totals.own, { answered: 17, missed: 1, busy: 0, rate: 94.4 });
  // Every call lands in exactly one group.
  const n = WHO.reduce(function (t, x) { return t + x.n; }, 0);
  assert.equal(Object.keys(r.totals).reduce(function (t, g) { return t + r.totals[g].answered + r.totals[g].missed + r.totals[g].busy; }, 0), n);
});

test('DWC-1: a caller on two rosters counts as own when either is the agent\'s', function () {
  assert.equal(h.call('dcCallerGroup_', 'int', 'Both', ['CSR'], HOMES), 'own');
  assert.equal(h.call('dcCallerGroup_', 'int', 'Both', ['Power'], HOMES), 'other');
  assert.equal(h.call('dcCallerGroup_', 'int', 'constructor', ['CSR'], HOMES), 'unlisted', 'an object key is not a roster name');
  assert.equal(h.call('dcCallerGroup_', 'ext', 'Bob', ['CSR'], HOMES), 'outside');
});

test('DWC-1: admin only; asks for work-window incoming calls of one department; no name, number or hash in the reply', function () {
  const sqls = [];
  installAdmin(function () {
    return { createStatement: function () {
      return { executeQuery: function (sql) { sqls.push(sql);
        return rsFor(JSON.stringify({ rows: WHO, days: 4, historyDays: 5, captureStart: '2026-03-18' })); }, close: function () {} };
    }, close: function () {} };
  });
  const req = { from: '2026-06-01', to: '2026-06-07', department: 'CSR' };
  const out = JSON.parse(JSON.stringify(h.call('getDirectCallerDepts', req)));
  assert.equal(sqls.length, 1);
  assert.match(sqls[0], /c\.direction = 'in' AND c\.in_window AND c\.department = 'CSR' AND c\.call_date BETWEEN '2026-06-01'::date AND '2026-06-07'::date/);
  assert.ok(!/other_hash|dial_in|other_ext/.test(sqls[0]));
  // Exception days (#81) are left out of the calls AND of both day counts.
  const realNotIn = h.ctx.exceptionNotInSql_;
  h.ctx.exceptionNotInSql_ = function (col, from, to, dept, dcol) { return ' AND EXC[' + [col, from, to, dept, dcol].join() + ']'; };
  try { h.call('getDirectCallerDepts', req); } finally { h.ctx.exceptionNotInSql_ = realNotIn; }
  assert.equal(sqls.pop().split('EXC[c.call_date,2026-06-01,2026-06-07,CSR,c.department]').length - 1, 3);
  assert.deepEqual(out.meta, { from: '2026-06-01', to: '2026-06-07', department: 'CSR', available: true, days: 4, historyDays: 5, captureStart: '2026-03-18' });
  // Anna calls nobody's reply but her own row: only agents, departments, counts.
  assert.ok(!/Carl|Zed Manager/.test(JSON.stringify(out)), 'the callers\' names stay on the server');
  assert.throws(function () { h.call('getDirectCallerDepts', { from: '2026-06-01', to: '2026-06-07', department: '' }); }, /department is required/);
  h.state.userEmail = 'manager@x.com';
  assert.throws(function () { h.call('getDirectCallerDepts', req); }, /admin/i, 'a CSR manager is refused their own department too');
  assert.equal(sqls.length, 1);
});

test('DWC-1: with Neon down it says unavailable -- there is no sheet copy to fall back to', function () {
  installAdmin(function () { return null; });
  const out = h.call('getDirectCallerDepts', { from: '2026-06-01', to: '2026-06-07', department: 'CSR' });
  assert.equal(out.meta.available, false);
  assert.equal(out.agents.length, 0);
});

test('DWC-1: the client asks only from an admin\'s own view, never in the shared payload', function () {
  const dir = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
  const s5 = fs.readFileSync(path.join(dir, 'script-5-dept.html'), 'utf8');
  assert.match(s5, /function dcwOn_\(\) \{ return typeof isAdminView_ === 'function' && isAdminView_\(\); \}/);
  assert.equal((s5.match(/\.getDirectCallerDepts\(/g) || []).length, 1);
  assert.match(s5, /if \(!dcwOn_\(\) \|\| !dept/);
  const gs = fs.readFileSync(path.join(dir, 'DirectCallReport.gs'), 'utf8');
  const shared = gs.slice(gs.indexOf('\nfunction computeDirectCallReport_('), gs.indexOf('\nfunction directCallViaRows_('));
  assert.ok(!/directCallerDeptsFold_|DIRECT_CALLER/.test(shared), 'the manager-visible report never carries it');
});
