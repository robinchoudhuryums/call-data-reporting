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
  h.ctx.getDashboardNeonConn_ = () => fakeConn(100, log);
  const out = J(h.call('probeNeonQueryTimeout'));
  assert.ok(gated, 'admin-gated');
  assert.equal(out.limit, 100);
  assert.equal(out.kinds.plain.runs, 'ok');
  assert.equal(out.kinds.prepared.runs, 'ok');
  assert.match(out.result, /^OK: setQueryTimeout accepts up to 100 s on a plain statement and 100 s on a prepared one \(refused from 101 s: Invalid argument\); 5 configured timeout\(s\) over it run unbounded today$/);
  const over = out.configured.filter((c) => c.over).map((c) => c.s).sort((a, b) => a - b);
  assert.deepEqual(over, [120, 120, 120, 120, 240]);
  assert.ok(out.configured.some((c) => /NEON_QUERY_TIMEOUT_S_/.test(c.where) && c.over), 'the dashboard wrapper is named');
  for (const l of log.filter((x) => x !== 'closed')) assert.match(l, /^SELECT 1 @100$/, 'only SELECT 1, at the limit: ' + l);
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
