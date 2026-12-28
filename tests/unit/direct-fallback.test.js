'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// Direct Call report SHEET FALLBACK (DC-1). Unlike every other Neon surface,
// `Direct Call History` (the sheet) is the PRIMARY for this data -- Neon is
// the mirror -- yet the report used to go dark on a Neon failure. Pinned here:
//   (1) SOURCE PARITY, the headline: one fixture served through the Neon path
//       (as the SQL's json shape) and through the sheet fallback produces the
//       SAME payload (modulo the disclosure field) -- both routes share
//       directCallShapePayload_, and this pins the aggregation mirror too
//       (per-(agent,dept) grouping B-1, distinct-agent kpi count, ORDER BY,
//       busy carve-out exclusion from the rate, prior kpis/deptsPrior);
//   (2) fallback payloads are NEVER cached; healthy payloads still cache;
//   (3) all three failure branches (conn null / null result / query throw)
//       reach the fallback; a missing sheet keeps available=false;
//   (4) dept scoping mirrors the SQL's department = <dept> predicate.

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'NeonCoverage.gs', 'DirectCallReport.gs'],
});

function install(opts) {
  opts = opts || {};
  h.state.cache.clear();
  h.ctx.resolveUser_ = function () {
    return { role: 'admin', department: null, email: 'x@x.com' };
  };
  h.ctx.getAllDepartments_ = function () { return ['CSR', 'Sales']; };
  h.ctx.isIsoDate_ = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s)); };
  h.ctx.reportFreshnessTag_ = function () { return 'tag'; };
  h.ctx.logReportUsage_ = function () {};
  // computePriorWindow_ lives in Data.gs (not loaded); BOTH paths call the
  // same function in prod, so its resolution is not what this suite pins.
  h.ctx.computePriorWindow_ = function () { return { from: PW.from, to: PW.to }; };
  install.connCalls = 0;
  h.ctx.getDashboardNeonConn_ = opts.conn !== undefined
    ? function () { install.connCalls++; return opts.conn; }
    : function () { install.connCalls++; return null; };
  // Counts reads of the Direct Call History sheet only: since D1 the healthy
  // path also opens the workbook for the company-holiday list (the missing-
  // workday test), which is not the fallback.
  install.ssOpened = 0;
  h.ctx.openSpreadsheet_ = function () {
    return {
      getSheetByName: function (name) {
        if (name !== 'Direct Call History') return null;
        install.ssOpened++;
        return opts.sheet || null;
      },
    };
  };
}

// Read-only fake of the Direct Call History sheet; `rows` are 18-wide
// display arrays (header implied at row 1).
function fakeSheet(rows) {
  return {
    getLastRow: function () { return rows.length + 1; },
    getRange: function (row, col, numRows, numCols) {
      return {
        getDisplayValues: function () {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const src = rows[row - 2 + r] || [];
            const line = [];
            for (let c = 0; c < numCols; c++) {
              const v = src[col - 1 + c];
              line.push(v == null ? '' : String(v));
            }
            out.push(line);
          }
          return out;
        },
      };
    },
  };
}

// Sheet row: [MonthYear, Date, Dept, Agent, ibIntAns, ibIntMF, ibIntMB,
// ibIntTalk, ibExtAns, ibExtMF, ibExtMB, ibExtTalk, obIntTot, obIntConn,
// obIntTalk, obExtTot, obExtConn, obExtTalk]
function row(date, dept, agent, nums) {
  return ['Aug 2026', date, dept, agent].concat(nums);
}

// D1: the coverage read runs first; it sees the fixture's dates, as the
// sheet path does (the last date with data = TO, every fixture date present).
const COVERAGE_JSON = JSON.stringify({ mx: '2026-08-20', days: ['2026-08-17', '2026-08-18', '2026-08-19', '2026-08-20'] });
function neonConnReturning(json) {
  return {
    createStatement: function () {
      return {
        executeQuery: function (sql) {
          let done = false;
          const body = String(sql).indexOf("'mx'") !== -1 ? COVERAGE_JSON : json;
          return {
            next: function () { if (done) return false; done = true; return true; },
            getString: function () { return body; },
            close: function () {},
          };
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

const FROM = '2026-08-19', TO = '2026-08-20';   // Wed-Thu
const PW = { from: '2026-08-17', to: '2026-08-18' };   // the stubbed prior window
const REQ = { from: FROM, to: TO, department: '' };

// The fixture. Ana is a crossover agent (rows in CSR and Sales) -- the kpi
// agent count must count her ONCE while the agents list carries two rows.
// Bob's busy misses must not drag his answer rate. Prior-window rows are
// placed via the REAL computePriorWindow_ so the R24 working-day semantics
// hold whatever they resolve to.
function fixtureRows(pw) {
  return [
    row(pw.from, 'CSR', 'Ana',  [1, 1, 0, 60,  0, 0, 0, 0,   1, 1, 30,  0, 0, 0]),
    row(pw.to,   'Sales', 'Cara', [2, 0, 0, 100, 0, 0, 0, 0,  0, 0, 0,  1, 1, 45]),
    row(FROM, 'CSR', 'Ana',  [3, 1, 0, 300,  2, 0, 1, 200,  1, 1, 50,  2, 1, 80]),
    row(FROM, 'CSR', 'Bob',  [0, 0, 4, 0,    1, 1, 0, 90,   0, 0, 0,   0, 0, 0]),
    row(TO,   'Sales', 'Ana', [5, 0, 0, 400,  0, 2, 0, 0,    3, 2, 120, 0, 0, 0]),
  ];
}

// Independent aggregation of the same fixture into the SQL's json shape --
// deliberately written from the SQL text, not by calling the fallback's
// helpers, so parity is a real cross-check.
function neonShapeFor(pw) {
  return JSON.stringify({
    kpis: { agents: 2, ibAnswered: 3 + 2 + 0 + 1 + 5 + 0, ibMissedFree: 1 + 0 + 0 + 1 + 0 + 2,
            ibMissedBusy: 0 + 1 + 4 + 0 + 0 + 0, ibTalkSec: 300 + 200 + 0 + 90 + 400 + 0,
            // DO-1: outbound = calls to colleagues (the int columns); the
            // outside calls' talk rides separately.
            obTotal: 1 + 0 + 3, obConnected: 1 + 0 + 2,
            obTalkSec: 50 + 0 + 120, obExtTalkSec: 80 + 0 + 0,
            // D1: the split, summed per side from the same three rows.
            ibIntAnswered: 3 + 0 + 5, ibExtAnswered: 2 + 1 + 0,
            ibIntMissedFree: 1 + 0 + 0, ibExtMissedFree: 0 + 1 + 2,
            ibIntMissedBusy: 0 + 4 + 0, ibExtMissedBusy: 1 + 0 + 0,
            obIntTotal: 1 + 0 + 3, obExtTotal: 2 + 0 + 0,
            obIntConnected: 1 + 0 + 2, obExtConnected: 1 + 0 + 0 },
    agents: [
      { agent: 'Ana', dept: 'CSR', ib_answered: 5, ib_missed_free: 1, ib_missed_busy: 1,
        ib_talk_sec: 500, ib_int_answered: 3, ib_ext_answered: 2,
        ib_int_missed_free: 1, ib_ext_missed_free: 0, ib_int_missed_busy: 0, ib_ext_missed_busy: 1,
        ob_int_connected: 1, ob_ext_connected: 1,
        ob_total: 1, ob_connected: 1, ob_talk_sec: 50, ob_ext_talk_sec: 80, ob_int_total: 1, ob_ext_total: 2 },
      { agent: 'Ana', dept: 'Sales', ib_answered: 5, ib_missed_free: 2, ib_missed_busy: 0,
        ib_talk_sec: 400, ib_int_answered: 5, ib_ext_answered: 0,
        ib_int_missed_free: 0, ib_ext_missed_free: 2, ib_int_missed_busy: 0, ib_ext_missed_busy: 0,
        ob_int_connected: 2, ob_ext_connected: 0,
        ob_total: 3, ob_connected: 2, ob_talk_sec: 120, ob_ext_talk_sec: 0, ob_int_total: 3, ob_ext_total: 0 },
      { agent: 'Bob', dept: 'CSR', ib_answered: 1, ib_missed_free: 1, ib_missed_busy: 4,
        ib_talk_sec: 90, ib_int_answered: 0, ib_ext_answered: 1,
        ib_int_missed_free: 0, ib_ext_missed_free: 1, ib_int_missed_busy: 4, ib_ext_missed_busy: 0,
        ob_int_connected: 0, ob_ext_connected: 0,
        ob_total: 0, ob_connected: 0, ob_talk_sec: 0, ob_ext_talk_sec: 0, ob_int_total: 0, ob_ext_total: 0 },
    ],
    kpisPrior: { ibAnswered: 1 + 0 + 2 + 0, ibMissedFree: 1 + 0 + 0 + 0,
                 ibMissedBusy: 0, ibTalkSec: 60 + 100,
                 obTotal: 1 + 0, obConnected: 1 + 0, obTalkSec: 30 + 0, obExtTotal: 0 + 1 },
    deptsPrior: [
      { dept: 'CSR', ib_answered: 1, ib_missed_free: 1, ib_missed_busy: 0, ob_total: 1 },
      { dept: 'Sales', ib_answered: 2, ib_missed_free: 0, ib_missed_busy: 0, ob_total: 0 },
    ],
    coverageStart: pw.from,
  });
}

function strip(payload) {
  const p = JSON.parse(JSON.stringify(payload));
  delete p.meta.fallbackSource;
  delete p.meta.computeMs;
  delete p.meta.cacheHit;
  // deptsPrior arrives in SQL grouping order vs JS insertion order -- sort
  // both for the comparison (the client keys it by dept name).
  p.deptsPrior.sort(function (a, b) { return a.dept < b.dept ? -1 : 1; });
  return p;
}

test('DC-1 SOURCE PARITY: Neon path and sheet fallback produce the same payload from one fixture', function () {
  const pw = PW;
  const rows = fixtureRows(pw);

  install({ conn: neonConnReturning(neonShapeFor(pw)) });
  const viaNeon = h.call('computeDirectCallReport_', { from: FROM, to: TO, dept: '', companyView: true });
  assert.equal(viaNeon.meta.fallbackSource, undefined);
  assert.equal(install.ssOpened, 0, 'healthy Neon path never touches the sheet');

  install({ sheet: fakeSheet(rows) });   // conn null -> fallback
  const viaSheet = h.call('computeDirectCallReport_', { from: FROM, to: TO, dept: '', companyView: true });
  assert.equal(viaSheet.meta.available, true);
  assert.equal(viaSheet.meta.fallbackSource, 'sheet');

  assert.deepEqual(strip(viaSheet), strip(viaNeon),
    'the two sources must shape byte-identical payloads (shared shaper + mirrored aggregation)');
  // DO-1 (owner 2026-11-05): outbound = calls to colleagues; outside numbers
  // ride as obExt (the Outbound view counts those).
  const k = JSON.parse(JSON.stringify(viaNeon.kpis));
  assert.deepEqual([k.obTotal, k.obConnected, k.obTalkSec], [4, 3, 170], 'colleague calls only');
  assert.deepEqual(k.obExt, { total: 2, connected: 1, talkSec: 80, attSec: 80 });
  const ana = JSON.parse(JSON.stringify(viaSheet.agents)).filter(function (a) { return a.agent === 'Ana' && a.dept === 'CSR'; })[0];
  assert.deepEqual([ana.obTotal, ana.obExt.total, ana.obExt.connected], [1, 2, 1]);
});

test('DC-1: fallback numbers -- busy carve-out, distinct-agent count, ordering', function () {
  const pw = PW;
  install({ sheet: fakeSheet(fixtureRows(pw)) });
  const out = h.call('computeDirectCallReport_', { from: FROM, to: TO, dept: '', companyView: true });
  assert.equal(out.kpis.agents, 2, 'crossover agent counted once (DISTINCT agent_name)');
  // Bob: 1 answered, 1 missed-free, 4 missed-busy -> rate excludes busy: 1/2.
  const bob = out.agents.filter(function (a) { return a.agent === 'Bob'; })[0];
  assert.equal(bob.ibAnswerRate, 50);
  assert.equal(bob.ibMissedBusy, 4);
  // Ordered ib_answered DESC then agent ASC: Ana(CSR,5), Ana(Sales,5), Bob(1).
  assert.deepEqual(JSON.parse(JSON.stringify(out.agents.map(function (a) { return a.agent + '/' + a.dept; }))),
    ['Ana/CSR', 'Ana/Sales', 'Bob/CSR']);
  assert.equal(out.meta.coverageStart, pw.from);
});

test('DC-1: dept scope mirrors the SQL department predicate', function () {
  const pw = PW;
  install({ sheet: fakeSheet(fixtureRows(pw)) });
  const out = h.call('computeDirectCallReport_', { from: FROM, to: TO, dept: 'CSR', companyView: false });
  assert.deepEqual(JSON.parse(JSON.stringify(out.agents.map(function (a) { return a.agent + '/' + a.dept; }))),
    ['Ana/CSR', 'Bob/CSR']);
  assert.equal(out.kpis.ibAnswered, 5 + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(out.deptsPrior)).map(function (d) { return d.dept; }),
    ['CSR'], 'prior aggregates scoped too');
});

test('DC-1: fallback payloads are never cached; healthy payloads still cache', function () {
  const pw = PW;
  install({ sheet: fakeSheet(fixtureRows(pw)) });
  const out = h.call('getDirectCallReport', REQ);
  assert.equal(out.meta.fallbackSource, 'sheet');
  // EXC-2: count REPORT keys only -- the exception-day list (excDays:v1) is
  // cached by its own reader once the fallback asks it about a row.
  const reportKeys = function () { return Array.from(h.state.cache.keys()).filter(function (k) { return k.indexOf('excDays:') !== 0; }).length; };
  assert.equal(reportKeys(), 0, 'a recovered Neon must not be masked for the TTL');

  install({ conn: neonConnReturning(neonShapeFor(pw)) });
  h.call('getDirectCallReport', REQ);
  assert.equal(reportKeys(), 1);
});

test('DC-1: a query THROW (not just conn-null) reaches the fallback', function () {
  const pw = PW;
  const throwingConn = {
    createStatement: function () { throw new Error('connection reset'); },
    close: function () {},
  };
  install({ conn: throwingConn, sheet: fakeSheet(fixtureRows(pw)) });
  const out = h.call('computeDirectCallReport_', { from: FROM, to: TO, dept: '', companyView: true });
  assert.equal(out.meta.fallbackSource, 'sheet');
  assert.equal(out.meta.available, true);
});

test('DC-1: missing sheet keeps the old behavior (available=false)', function () {
  install({ sheet: null });
  const out = h.call('computeDirectCallReport_', { from: FROM, to: TO, dept: '', companyView: true });
  assert.equal(out.meta.available, false);
  assert.equal(out.meta.fallbackSource, undefined);
});

test('DO-1: the Neon query sums the colleague (int) outbound columns only -- outside calls ride as obExt', function () {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'DirectCallReport.gs'), 'utf8');
  assert.ok(src.indexOf('ob_int_total+ob_ext_total') === -1 && src.indexOf('ob_int_connected+ob_ext_connected') === -1
    && src.indexOf('ob_int_talk_sec+ob_ext_talk_sec') === -1, 'no outbound figure adds the outside calls back in');
  assert.match(src, /"sum\(ob_int_total\) AS ob_total, " \+/);
  assert.match(src, /"'obTotal', COALESCE\(sum\(ob_int_total\),0\), " \+/);
  assert.match(src, /DIRECT_CALL_CACHE_KEY_PREFIX = 'directCall:v10'/);   // CNH-1 bumped it (DID-4: v9)
});

// GCA-7 (broad-scan 2026-11-09, Batch 6): a Neon payload whose direct-line /
// main-line split could not be read was cached for 6 h, and DIAL_IN_LABELS --
// which decides what counts as a main line -- was not in the key.
test('GCA-7: a failed via read is cached briefly; a healthy one for the full tier; the labels are in the key', function () {
  const pw = PW;
  const ttlOf = function () {
    const keys = Object.keys(h.state.cacheTtls).filter(function (k) { return /^directCall:v\d+:/.test(k); });
    assert.equal(keys.length, 1, 'one report key: ' + keys.join(' | '));
    return { key: keys[0], ttl: h.state.cacheTtls[keys[0]] };
  };
  const reset = function () { Object.keys(h.state.cacheTtls).forEach(function (k) { delete h.state.cacheTtls[k]; }); };
  // The via query answers with a non-array (this suite's default conn returns
  // the report blob for every query) -> the split is unreadable.
  reset();
  install({ conn: neonConnReturning(neonShapeFor(pw)) });
  const failed = h.call('getDirectCallReport', REQ);
  assert.equal(failed.meta.viaAvailable, false);
  assert.equal(ttlOf().ttl, 600, 'held briefly, so the split returns soon after the read does');
  // The via query answers: the full tier.
  const okConn = neonConnReturning(neonShapeFor(pw));
  const baseCreate = okConn.createStatement;
  okConn.createStatement = function () {
    const st = baseCreate();
    const run = st.executeQuery;
    st.executeQuery = function (sql) {
      if (/FROM direct_calls/.test(String(sql))) {
        let done = false;
        return { next: function () { if (done) return false; done = true; return true; }, getString: function () { return '[]'; }, close: function () {} };
      }
      return run(sql);
    };
    return st;
  };
  reset();
  install({ conn: okConn });
  const ok = h.call('getDirectCallReport', REQ);
  assert.equal(ok.meta.viaAvailable, true);
  const plain = ttlOf();
  assert.equal(plain.ttl, 6 * 3600);
  assert.doesNotMatch(plain.key, /:dl/, 'no DIAL_IN_LABELS: the key is what it was');
  // An edit to the labels is a different key.
  reset();
  install({ conn: okConn });
  h.state.props.DIAL_IN_LABELS = '8005551000 = Main line';
  h.call('getDirectCallReport', REQ);
  const labelled = ttlOf().key;
  reset();
  install({ conn: okConn });
  h.state.props.DIAL_IN_LABELS = '8005551000 = Main line, 8005552000 = Billing';
  h.call('getDirectCallReport', REQ);
  const edited = ttlOf().key;
  delete h.state.props.DIAL_IN_LABELS;
  assert.match(labelled, /:dl[0-9a-z]+$/i);
  assert.notEqual(labelled, edited);
  assert.notEqual(labelled, plain.key);
});
