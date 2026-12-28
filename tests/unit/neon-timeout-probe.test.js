'use strict';

// NTQ-1 (owner 2026-12-16): probeDirectLineNumbers' live run logged
// "setQueryTimeout(120) refused: Invalid argument", and every connection
// wrapper try/catches that call, so a timeout over the platform's limit is
// dropped silently. probeNeonQueryTimeout (NeonRead.gs, admin, editor-run,
// read-only) finds the limit on a real statement, plain and prepared, checks
// the largest accepted value still runs a query, and lists every configured
// timeout in the three projects that is over it. Pinned here: the search (a
// ceiling found exactly, a non-ceiling shape flagged), the verdict line, the
// configured list (dashboard values live, sibling values pinned to source),
// and that it only ever runs SELECT 1.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');

const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'NeonRead.gs', 'NeonRetention.gs'] });
const J = (x) => JSON.parse(JSON.stringify(x));
const ROOT = path.join(__dirname, '..', '..', 'apps-script');

test('NTQ-1: ntqSearch_ finds an exact ceiling between the candidates', function () {
  const r = J(h.call('ntqSearch_', function (s) { return s <= 97 ? null : 'Invalid argument'; }, [5, 60, 90, 120, 300]));
  assert.equal(r.max, 97);
  assert.equal(r.minRefused, 98);
  assert.equal(r.refusedMsg, 'Invalid argument');
  assert.equal(r.monotonic, true);
});

test('NTQ-1: ntqSearch_ -- everything accepted, nothing accepted, and a refusal below an accepted value', function () {
  const all = J(h.call('ntqSearch_', function () { return null; }, [5, 120, 300]));
  assert.equal(all.max, 300);
  assert.equal(all.minRefused, null);
  const none = J(h.call('ntqSearch_', function () { return 'nope'; }, [5, 120]));
  assert.equal(none.max, null);
  assert.equal(none.refusedMsg, 'nope');
  const odd = J(h.call('ntqSearch_', function (s) { return s === 30 ? 'odd' : null; }, [5, 30, 60]));
  assert.equal(odd.monotonic, false, 'a refusal below an accepted value is not a ceiling');
  assert.equal(odd.tried.length, 3, 'no narrowing on a non-ceiling shape');
});

function fakeConn(limit, log) {
  function stmt(sql) {
    let t = null;
    return {
      setQueryTimeout: function (s) { if (s > limit) throw new Error('Invalid argument'); t = s; },
      executeQuery: function (q) {
        log.push((q || sql) + ' @' + t);
        let n = 0;
        return { next: () => n++ === 0, close() {} };
      },
      close() {},
    };
  }
  return {
    createStatement: function () { return stmt(null); },
    prepareStatement: function (sql) { return stmt(sql); },
    close() { log.push('closed'); },
  };
}

test('NTQ-1: the probe names the limit, confirms it runs, and lists the configured timeouts over it', function () {
  const log = [];
  let gated = false;
  h.ctx.assertAdmin_ = () => { gated = true; };
  h.ctx.getDashboardNeonConn_ = () => fakeConn(20, log);
  const out = J(h.call('probeNeonQueryTimeout'));
  assert.ok(gated, 'admin-gated');
  assert.equal(out.limit, 20);
  assert.equal(out.kinds.plain.runs, 'ok');
  assert.equal(out.kinds.prepared.runs, 'ok');
  assert.match(out.result, /^OK: setQueryTimeout accepts up to 20 s on a plain statement and 20 s on a prepared one \(refused from 21 s: Invalid argument\); 5 configured timeout\(s\) over it run unbounded today$/);
  const over = out.configured.filter((c) => c.over).map((c) => c.s).sort((a, b) => a - b);
  assert.deepEqual(over, [30, 30, 30, 30, 30]);
  assert.ok(out.configured.some((c) => /NEON_QUERY_TIMEOUT_S_/.test(c.where) && c.over), 'the dashboard wrapper is named');
  for (const l of log.filter((x) => x !== 'closed')) assert.match(l, /^SELECT 1 @20$/, 'only SELECT 1, at the limit: ' + l);
  assert.equal(log[log.length - 1], 'closed', 'the connection is closed');
});

test('NTQ-1: Neon unreachable is a FAILED line, never a throw', function () {
  h.ctx.assertAdmin_ = () => {};
  h.ctx.getDashboardNeonConn_ = () => null;
  assert.equal(J(h.call('probeNeonQueryTimeout')).result, 'FAILED (Neon unreachable)');
});

test('NTQ-1: the sibling-project timeouts the probe reports match their source', function () {
  const list = J(h.ctx.NTQ_SIBLING_TIMEOUTS_);
  for (const e of list) {
    const m = e.where.match(/^(cdr-report|cdr-import) (\S+) (\w+)/);
    assert.ok(m, 'where names project, file and constant: ' + e.where);
    const src = fs.readFileSync(path.join(ROOT, m[1], m[2]), 'utf8');
    const v = src.match(new RegExp('var ' + m[3] + ' = (\\d+);'));
    assert.ok(v, m[3] + ' is still declared in ' + m[1] + '/' + m[2]);
    assert.equal(Number(v[1]), e.s, m[3] + ' moved; update NTQ_SIBLING_TIMEOUTS_');
  }
});

// NTQ-2 (owner 2026-12-16): the live probe found the platform's ceiling at
// 30 s. Every larger request was refused -- dropped silently where a try/catch
// wrapped it (the wrappers, the retention prune, the backfills), and THROWN
// where none did (NC-1's delete, the Outlier Fix Neon rename, the merge's Neon
// clean-up, probeOutboundCallMix), failing those paths on every run. Pinned
// both ways: no literal or constant timeout over 30 anywhere, and the two
// connection wrappers clamp a larger request instead of dropping it.
const NTQ_MAX = 30;
test('NTQ-2: no setQueryTimeout in the three projects asks for more than the 30 s the platform accepts', function () {
  const bad = [];
  for (const proj of ['department-dashboard', 'cdr-import', 'cdr-report', 'dqe-report']) {
    const dir = path.join(ROOT, proj);
    for (const f of fs.readdirSync(dir).filter((x) => /\.(gs|js|html)$/.test(x))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8').replace(/(^|[^:])\/\/.*$/gm, '$1');   // comments may quote old values
      const consts = {};
      let m;
      const reC = /var (\w*TIMEOUT_S_) = (\d+);/g;
      while ((m = reC.exec(src)) !== null) consts[m[1]] = Number(m[2]);
      const reCall = /setQueryTimeout\(\s*(\d+|[A-Z_][A-Z0-9_]*)\s*\)|queryTimeoutS:\s*(\d+|[A-Z_][A-Z0-9_]*)/g;
      while ((m = reCall.exec(src)) !== null) {
        const arg = m[1] || m[2];
        const v = /^\d+$/.test(arg) ? Number(arg) : consts[arg];
        if (typeof v === 'number' && v > NTQ_MAX) bad.push(proj + '/' + f + ': ' + m[0] + ' = ' + v);
      }
      for (const k of Object.keys(consts)) {
        if (/QUERY_TIMEOUT_S_|STMT_TIMEOUT_S_/.test(k) && consts[k] > NTQ_MAX) bad.push(proj + '/' + f + ': ' + k + ' = ' + consts[k]);
      }
    }
  }
  assert.deepEqual(bad, [], 'Apps Script JDBC refuses a query timeout over 30 s (probeNeonQueryTimeout, Operator State #103); '
    + 'a refused value either throws or, inside a try/catch, leaves the statement UNBOUNDED');
});

test('NTQ-2: both connection wrappers clamp a larger request to 30 s instead of dropping it', function () {
  const timeouts = [];
  const stmt = function () { return { setQueryTimeout: queryTimeout(function (s) { timeouts.push(s); }) }; };
  const raw = { prepareStatement: stmt, createStatement: stmt, close: function () {} };
  h.call('neonTimedConn_', raw, 240).createStatement();
  h.call('neonTimedConn_', raw, 10).createStatement();
  h.call('neonTimedConn_', raw, undefined).createStatement();
  const c = loadGas({ project: 'cdr-report', files: ['dbHistorical.js'] });
  c.call('cdrTimedConn_', raw, 240).prepareStatement('x');
  assert.deepEqual(timeouts, [30, 10, 30, 30]);
});
