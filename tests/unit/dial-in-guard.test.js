'use strict';
// CNH-1 / CNH-2 (cycle 262 Batch 2, scan F3) -- a stored "number dialed in" is
// shown only when it is proven NOT to be the caller's own number.
//
// On a call an employee places and hands to a colleague, 8x8 writes the
// outside party's own number where the dialed company line normally is. The
// capture stopped storing that (DID-5) and a repair clears stored rows
// (Operator State #104) -- but the repair is a manual, one-time step. Until it
// has run, every reader of direct_calls.dial_in / inbound_calls.dial_in_number
// would show a caller's number as "the line dialed". These tests pin:
//   * the guard's verdicts (Util.gs), incl. that it FAILS CLOSED;
//   * each reader that ships a dial-in to a client applies it;
//   * the Health row that counts the rows still unrepaired;
//   * a sweep: a dashboard file that reads a stored dial-in uses the guard.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'CallerLookup.gs', 'InboundReport.gs', 'OutboundReport.gs',
  'DirectCallReport.gs', 'SystemHealth.gs'] });
const imp = loadGas({ project: 'cdr-import', files: ['neonWrite.js'] });
const J = function (v) { return JSON.parse(JSON.stringify(v)); };
const SECRET = 'sekret';
const H = function (text) { return h.call('dialInHashHex_', text, SECRET); };

// The outside party of the owner's hand-over call, in the forms the feed uses.
const PARTY10 = '9039167672', PARTY11 = '19039167672';
const OTHER = H('+12145550000');           // some other caller's hash
const LINE = '2145550101';                 // a real company line (someone's direct number)

function withProps(props, fn) {
  const saved = h.state.props;
  h.state.props = Object.assign({ ADMIN_EMAILS: 'x@x.com' }, props || {});
  try { return fn(); } finally { h.state.props = saved; }
}
const verdict = function (dial, hashes, props) {
  return withProps(props === undefined ? { HMAC_SECRET: SECRET } : props, function () { return h.call('dialInVerdict_', dial, hashes); });
};

// ── the hash is the capture's own ────────────────────────────────────────────

test('CNH-1: the guard hashes exactly as the capture and Caller Lookup do', function () {
  ['+19039167672', '+9039167672', '+442071234567'].forEach(function (n) {
    assert.equal(H(n), imp.call('cdrHashPhone_', n, SECRET), 'cdr-import cdrHashPhone_ for ' + n.length + ' chars');
    assert.equal(H(n), h.call('callerLookupHashPhone_', n, SECRET));
  });
  assert.match(H('+19039167672'), /^[0-9a-f]{64}$/);
});

test('CNH-1: a number is tried in both country-code forms, as the capture may have stored its caller', function () {
  assert.deepEqual(J(h.call('dialInPartyForms_', PARTY10)), ['+' + PARTY10, '+1' + PARTY10]);
  assert.deepEqual(J(h.call('dialInPartyForms_', PARTY11)), ['+' + PARTY11, '+' + PARTY10]);
  assert.deepEqual(J(h.call('dialInPartyForms_', '442071234567')), ['+442071234567'], 'no second form for a non-US number');
});

// ── the verdicts ─────────────────────────────────────────────────────────────

test('CNH-1: a dial-in that hashes to the row\'s own caller is the caller\'s number -- in any pairing of the two forms', function () {
  assert.equal(verdict(PARTY10, H('+' + PARTY10)), 'party');
  assert.equal(verdict(PARTY10, H('+' + PARTY11)), 'party', 'col Q without the country code, the caller cell with it (the owner\'s call)');
  assert.equal(verdict(PARTY11, H('+' + PARTY11)), 'party');
  assert.equal(verdict(PARTY11, H('+' + PARTY10)), 'party', 'col Q with the country code, the caller cell without');
  assert.equal(verdict('(903) 916-7672', H('+' + PARTY11)), 'party', 'formatting never hides it');
});

test('CNH-1: a dial-in somebody ELSE dialed is a company line', function () {
  assert.equal(verdict(LINE, OTHER), 'line');
  assert.equal(withProps({ HMAC_SECRET: SECRET }, function () { return h.call('dialInShown_', LINE, OTHER); }), LINE);
  assert.equal(withProps({ HMAC_SECRET: SECRET }, function () { return h.call('dialInShown_', PARTY10, H('+' + PARTY11)); }), null);
});

test('CNH-1: with no proof the number is NOT shown -- no stored hash, or no secret in this project', function () {
  assert.equal(verdict(LINE, null), 'unknown');
  assert.equal(verdict(LINE, ''), 'unknown');
  assert.equal(verdict(LINE, [null, undefined, '  ']), 'unknown');
  assert.equal(verdict(LINE, OTHER, {}), 'unknown', 'HMAC_SECRET unset: nothing can be checked');
  assert.equal(verdict(PARTY10, H('+' + PARTY10), {}), 'unknown', 'and a caller\'s number is still not shown');
  assert.equal(withProps({}, function () { return h.call('dialInShown_', LINE, OTHER); }), null);
});

test('CNH-1: a labelled main line is shown whatever else is known; an extension-length value never is', function () {
  const labels = { DIAL_IN_LABELS: '18005550100=Main line, 2145559999=Sales line' };
  assert.equal(verdict('18005550100', null, labels), 'line', 'no hash, no secret -- still a known company line');
  assert.equal(verdict('8005550100', null, labels), 'line', 'the ten-digit form of an eleven-digit key');
  assert.equal(verdict('12145559999', null, labels), 'line', 'the eleven-digit form of a ten-digit key');
  assert.equal(verdict('248', OTHER), 'none');
  assert.equal(verdict('', OTHER), 'none');
  assert.equal(verdict(null, OTHER), 'none');
  assert.equal(withProps({ HMAC_SECRET: SECRET }, function () { return h.call('dialInShown_', '248', OTHER); }), null);
});

test('CNH-1: a grouped read is the caller\'s number only when EVERY hash given is its own', function () {
  assert.equal(verdict(PARTY10, [H('+' + PARTY10), H('+' + PARTY11)]), 'party', 'the two forms of one caller');
  assert.equal(verdict(PARTY10, [H('+' + PARTY10), H('+' + PARTY10)]), 'party');
  assert.equal(verdict(LINE, [OTHER, H('+13105550000')]), 'line');
  assert.equal(verdict(PARTY10, [H('+' + PARTY10), OTHER]), 'line', 'someone else dialed it too: a line');
});

// ── the readers ──────────────────────────────────────────────────────────────

test('CNH-1: the call journey shows "dialed" only for a proven company line', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const shape = function (dial, hash) {
      return J(h.call('callerLookupShapeCall_', { call_date: '2026-12-10', call_id: 'c1', dial_in_number: dial, caller_hash: hash }));
    };
    const handOver = shape(PARTY10, H('+' + PARTY11));
    assert.equal(handOver.dialIn, null);
    assert.ok(!JSON.stringify(handOver).includes(PARTY10), 'the caller\'s number is nowhere in the shaped call');
    assert.ok(!/[0-9a-f]{64}/.test(JSON.stringify(handOver)), 'nor is the hash that proved it');
    assert.equal(shape(LINE, OTHER).dialIn, LINE);
    assert.equal(shape(LINE, null).dialIn, null, 'no stored hash: not shown');
  });
  // Both sheet fallbacks hand the tab's caller-hash column to the shaper.
  const cl = fs.readFileSync(path.join(DASH, 'CallerLookup.gs'), 'utf8');
  assert.match(cl, /caller_hash: String\(r\[3\] == null \? '' : r\[3\]\)\.trim\(\),[^\n]*\n\s*dial_in_number: String\(r\[4\]/);
  const ib = fs.readFileSync(path.join(DASH, 'InboundReport.gs'), 'utf8');
  assert.match(ib, /caller_hash:\s+cell\(3\) \|\| null,[^\n]*\n\s*dial_in_number:\s+cell\(4\) \|\| null,/);
});

test('CNH-1: the callback drill rows carry a dial-in only when proven, and never the hash', function () {
  withProps({ HMAC_SECRET: SECRET, DIAL_IN_LABELS: '18005550100=Main line' }, function () {
    const by = J(h.call('obDetailRowsByKey_', [
      { call_date: '2026-12-10', call_id: 'a', dial_in_number: PARTY10, caller_hash: H('+' + PARTY11) },
      { call_date: '2026-12-10', call_id: 'b', dial_in_number: LINE, caller_hash: OTHER },
      { call_date: '2026-12-10', call_id: 'c', dial_in_number: '18005550100', caller_hash: null },
      { call_date: '2026-12-10', call_id: 'd', dial_in_number: LINE, caller_hash: null },
    ]));
    assert.equal(by['2026-12-10|a'].dialIn, null, 'a hand-over row the repair has not reached');
    assert.equal(by['2026-12-10|b'].dialIn, LINE);
    assert.equal(by['2026-12-10|c'].dialIn, 'Main line', 'a labelled line keeps its label');
    assert.equal(by['2026-12-10|d'].dialIn, null);
    const text = JSON.stringify(by);
    assert.ok(!text.includes(PARTY10) && !/[0-9a-f]{64}/.test(text) && !/caller_hash/.test(text));
  });
  const ob = fs.readFileSync(path.join(DASH, 'OutboundReport.gs'), 'utf8');
  assert.match(ob, /c\.dial_in_number, c\.disposition, '\s*\n\s*\+\s*'c\.caller_hash '/, 'the detail query reads the proof');
  assert.match(ob, /caller_hash: String\(r\[3\] == null \? '' : r\[3\]\)\.trim\(\),\s*\/\/ CNH-1/, 'and so does the sheet fallback');
});

test('CNH-1: Inbound "by advertised line" folds what may not be shown into (none), re-weighting the wait', function () {
  withProps({ HMAC_SECRET: SECRET, DIAL_IN_LABELS: '18005550100=Main line' }, function () {
    const rows = [
      { label: '18005550100', calls: 40, answered: 30, abandoned: 5, avg_wait: 20, ph1: null, ph2: null },
      { label: '(none)', calls: 10, answered: 8, abandoned: 1, avg_wait: 10, ph1: 'x', ph2: 'y' },
      { label: LINE, calls: 6, answered: 6, abandoned: 0, avg_wait: 5, ph1: OTHER, ph2: OTHER, agent_label: 'Anna' },
      { label: PARTY10, calls: 2, answered: 2, abandoned: 0, avg_wait: 70, ph1: H('+' + PARTY11), ph2: H('+' + PARTY11), agent_label: 'Bob' },
      { label: '3105550000', calls: 3, answered: 1, abandoned: 2, avg_wait: 30, ph1: null, ph2: null },
    ];
    const out = J(h.call('inboundGuardDialInRows_', rows, 'label', null));
    assert.deepEqual(out.map(function (r) { return [r.label, r.calls, r.answered, r.abandoned, r.avg_wait]; }), [
      ['18005550100', 40, 30, 5, 20],
      ['(none)', 15, 11, 3, 22],          // (10*10 + 2*70 + 3*30) / 15 = 22
      [LINE, 6, 6, 0, 5],
    ]);
    const text = JSON.stringify(out);
    assert.ok(!text.includes(PARTY10) && !text.includes('3105550000'), 'neither the caller\'s number nor the unproven one survives');
    assert.ok(!/ph1|ph2/.test(text), 'the proof hashes are removed from every row');
  });
});

test('CNH-1: the line x insurer cross-cut folds within the same insurer, and makes a (none) row when there is none', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const out = J(h.call('inboundGuardDialInRows_', [
      { dial_in: LINE, insurer: 'Acme', calls: 5, answered: 5, abandoned: 0, ph1: OTHER, ph2: OTHER },
      { dial_in: PARTY10, insurer: 'Acme', calls: 2, answered: 2, abandoned: 0, ph1: H('+' + PARTY10), ph2: H('+' + PARTY10) },
      { dial_in: '(none)', insurer: 'Beta', calls: 1, answered: 1, abandoned: 0, ph1: 'q', ph2: 'q' },
      { dial_in: PARTY11, insurer: 'Beta', calls: 4, answered: 3, abandoned: 1, ph1: H('+' + PARTY11), ph2: H('+' + PARTY11) },
    ], 'dial_in', 'insurer'));
    assert.deepEqual(out.map(function (r) { return [r.dial_in, r.insurer, r.calls]; }),
      [[LINE, 'Acme', 5], ['(none)', 'Beta', 5], ['(none)', 'Acme', 2]]);
  });
  assert.deepEqual(J(h.call('inboundGuardDialInRows_', [], 'label', null)), []);
  assert.equal(h.call('inboundGuardDialInRows_', null, 'label', null), null);
});

test('CNH-1: the Inbound query reads the proof for both cuts, and a fold cannot hide that the list was cut', function () {
  const src = fs.readFileSync(path.join(DASH, 'InboundReport.gs'), 'utf8');
  assert.match(src, /AS avg_wait, " \+[\s\S]{0,300}"min\(caller_hash\) AS ph1, max\(caller_hash\) AS ph2" \+/);
  assert.match(src, /"min\(c\.caller_hash\) AS ph1, max\(c\.caller_hash\) AS ph2 " \+/);
  assert.match(src, /const rawLen = \{ byDialIn: \(obj\.byDialIn \|\| \[\]\)\.length[\s\S]{0,400}rawLen\[k\] > INBOUND_TOP_N\) topTruncated\[k\] = true;/);
  assert.ok(src.indexOf("obj.byDialIn = inboundGuardDialInRows_(obj.byDialIn, 'label', null);") < src.indexOf('const dlMap = inboundDialInLabels_();'),
    'the guard runs before the labels are applied');
});

// ── the Direct report ────────────────────────────────────────────────────────

function viaRow(agent, cls, outcome, num, n, ph1, ph2) {
  return { agent: agent, dept: 'CSR', cls: cls, outcome: outcome, num: num, n: n, ph1: ph1 === undefined ? null : ph1, ph2: ph2 === undefined ? ph1 || null : ph2 };
}
function applyVia(rows) {
  const guarded = h.call('directCallGuardViaRows_', rows);
  const payload = { meta: {}, kpis: {}, agents: [{ agent: 'Anna', dept: 'CSR' }, { agent: 'Bob', dept: 'CSR' }] };
  return J(h.inExecution(function () { return h.ctx.directCallApplyVia_(payload, guarded); }));
}

test('CNH-1: an unrepaired hand-over row reads "via a colleague" and its number is never listed', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const p = applyVia([
      viaRow('Anna', 'line', 'answered', LINE, 7, OTHER, H('+13105550000')),
      viaRow('Anna', 'line', 'answered', PARTY10, 2, H('+' + PARTY11)),
      viaRow('Anna', 'main', 'answered', null, 3),
      viaRow('Bob', 'line', 'missed_free', PARTY10, 1, H('+' + PARTY11)),
    ]);
    const anna = p.agents[0], bob = p.agents[1];
    assert.equal(anna.via.line.answered, 7, 'the real line\'s calls only');
    assert.equal(anna.via.colleague.answered, 2, 'what the repair would store');
    assert.equal(anna.via.main.answered, 3);
    assert.deepEqual(anna.lineNumbers, [{ number: LINE, calls: 7 }]);
    assert.equal(bob.via.colleague.missedFree, 1);
    assert.deepEqual(bob.lineNumbers, []);
    assert.equal(p.kpis.via.colleague.answered, 2);
    assert.equal(p.meta.lineNumbersWithheld, 0);
    const text = JSON.stringify(p);
    assert.ok(!text.includes(PARTY10), 'the outside party\'s number is nowhere in the payload');
    assert.ok(!/[0-9a-f]{64}|ph1|ph2/.test(text), 'nor is a hash');
  });
});

test('CNH-1: a number nothing proves is still counted as a direct line but not listed -- and the payload says how many', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const p = applyVia([
      viaRow('Anna', 'line', 'answered', LINE, 4, null),           // no party hash on any of its rows
      viaRow('Anna', 'line', 'answered', '3105550000', 1, null),
    ]);
    assert.equal(p.agents[0].via.line.answered, 5);
    assert.deepEqual(p.agents[0].lineNumbers, []);
    assert.equal(p.meta.lineNumbersWithheld, 2);
  });
  // With no secret every unlabelled number is unproven -- including a caller's.
  withProps({}, function () {
    const p = applyVia([viaRow('Anna', 'line', 'answered', PARTY10, 2, H('+' + PARTY11)), viaRow('Anna', 'line', 'answered', LINE, 4, OTHER)]);
    assert.deepEqual(p.agents[0].lineNumbers, []);
    assert.equal(p.meta.lineNumbersWithheld, 2);
    assert.ok(!JSON.stringify(p).includes(PARTY10));
  });
});

test('CNH-1: one verdict per number -- proven a line by any of its groups wins over a group with no hash', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const p = applyVia([
      viaRow('Anna', 'line', 'answered', LINE, 4, null),
      viaRow('Bob', 'line', 'answered', LINE, 1, OTHER),
      // and a hand-over number is a hand-over for every agent, hashed row or not
      viaRow('Anna', 'line', 'missed_free', PARTY10, 1, null),
      viaRow('Bob', 'line', 'answered', PARTY10, 1, H('+' + PARTY10)),
    ]);
    assert.deepEqual(p.agents[0].lineNumbers, [{ number: LINE, calls: 4 }]);
    assert.deepEqual(p.agents[1].lineNumbers, [{ number: LINE, calls: 1 }]);
    assert.equal(p.agents[0].via.colleague.missedFree, 1);
    assert.equal(p.agents[1].via.colleague.answered, 1);
    assert.equal(p.meta.lineNumbersWithheld, 0);
  });
});

test('CNH-1: rows with no number pass through; an unreadable split stays unreadable', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const p = applyVia([viaRow('Anna', 'line', 'answered', null, 4), viaRow('Anna', 'unsplit', 'answered', null, 2)]);
    assert.equal(p.agents[0].via.line.answered, 4);
    assert.equal(p.agents[0].via.unsplit.answered, 2);
  });
  assert.equal(h.call('directCallGuardViaRows_', null), null);
  const src = fs.readFileSync(path.join(DASH, 'DirectCallReport.gs'), 'utf8');
  assert.match(src, /return Array\.isArray\(parsed\) \? directCallGuardViaRows_\(parsed\) : null;/, 'the read returns guarded rows only');
});

test('CNH-1: the Direct read itself hands back guarded rows -- the number and its proof never leave it', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const sqls = [];
    const conn = { createStatement: function () {
      return { executeQuery: function (sql) {
        sqls.push(sql);
        let done = false;
        const rows = [viaRow('Anna', 'line', 'answered', PARTY10, 2, H('+' + PARTY11)), viaRow('Anna', 'line', 'answered', LINE, 5, OTHER)];
        return { next: function () { if (done) return false; done = true; return true; }, getString: function () { return JSON.stringify(rows); }, close: function () {} };
      }, close: function () {} };
    } };
    const out = h.inExecution(function () {
      return h.ctx.directCallViaRows_(conn, { companyView: true }, '2026-12-01', '2026-12-10');
    });
    assert.equal(out.withheld, 0);
    const rows = J(out);
    assert.deepEqual(rows.map(function (r) { return [r.cls, r.num, r.n]; }), [['colleague', null, 2], ['line', LINE, 5]]);
    assert.ok(!/ph1|ph2/.test(JSON.stringify(rows)) && !JSON.stringify(rows).includes(PARTY10));
    assert.match(sqls[0], /c\.other_hash AS oh, CASE/);
  });
});

// ── the Health row ───────────────────────────────────────────────────────────

function healthConn(byTable, log) {
  return {
    createStatement: function () {
      return {
        setQueryTimeout: queryTimeout(function (s) { log.timeouts.push(s); }),
        executeQuery: function (sql) {
          log.sql.push(sql);
          const tb = /FROM (direct_calls|inbound_calls) t WHERE/.exec(sql)[1];
          const v = byTable[tb];
          if (v instanceof Error) throw v;
          let done = false;
          return { next: function () { if (done) return false; done = true; return true; },
                   getString: function () { return JSON.stringify(v); }, close: function () {} };
        },
        close: function () {},
      };
    },
  };
}

test('CNH-2: the Health row counts the rows still holding a caller\'s number -- and names no number', function () {
  withProps({ HMAC_SECRET: SECRET, DIAL_IN_LABELS: '18005550100=Main line' }, function () {
    const log = { sql: [], timeouts: [] };
    const conn = healthConn({
      direct_calls: { cand: [
        { n: PARTY10, h1: H('+' + PARTY11), h2: H('+' + PARTY11), c: 3, first: '2026-11-03', last: '2026-12-01' },
        { n: LINE, h1: OTHER, h2: OTHER, c: 9, first: '2026-10-01', last: '2026-12-10' },     // a rarely called real line
        { n: '3105550000', h1: null, h2: null, c: 2, first: '2026-10-05', last: '2026-10-05' },
      ], short: 4 },
      inbound_calls: { cand: [
        { n: PARTY11, h1: H('+' + PARTY10), h2: H('+' + PARTY11), c: 5, first: '2026-10-20', last: '2026-12-15' },
        { n: '18005550100', h1: null, h2: null, c: 50, first: '2026-10-01', last: '2026-12-17' },   // labelled: a line
      ], short: 0 },
    }, log);
    const rows = h.inExecution(function () { return h.ctx.healthDialInPartyProbe_(conn); });
    const v = J(h.inExecution(function () { return h.ctx.healthDialInPartyVerdict_(rows); }));
    assert.equal(v.status, 'warn');
    assert.equal(v.value, '8 row(s) still hold a caller\'s own number as the dial-in (direct_calls 3, inbound_calls 5), calls from 2026-10-20 to 2026-12-15');
    assert.match(v.hint, /Reports already hide these/);
    assert.match(v.hint, /previewDialInHandOvers\(\), take a Neon backup, then repairDialInHandOvers\(\) \(Operator State #104\)/);
    assert.match(v.hint, /2 more row\(s\) hold a dial-in nothing proves is a company line/);
    assert.match(v.hint, /4 row\(s\) hold an extension-length value/);
    const text = JSON.stringify(v);
    [PARTY10, '3105550000', LINE].forEach(function (n) { assert.ok(!text.includes(n), 'no number in the Health payload'); });
    assert.ok(!/[0-9a-f]{64}/.test(text));
    // The read: only numbers a caller's own number could be, per table, bounded.
    assert.equal(log.sql.length, 2);
    assert.match(log.sql[0], /FROM direct_calls t WHERE t\.direction = 'in' AND t\.side = 'ext' AND length\(COALESCE\(to_jsonb\(t\)->>'dial_in', ''\)\) >= 10 GROUP BY 1 HAVING count\(DISTINCT t\.other_hash\) <= 2/);
    assert.match(log.sql[1], /FROM inbound_calls t WHERE TRUE AND length\(COALESCE\(t\.dial_in_number, ''\)\) >= 10 GROUP BY 1 HAVING count\(DISTINCT t\.caller_hash\) <= 2/);
    assert.ok(log.timeouts.length === 2 && log.timeouts.every(function (s) { return s === 30; }), 'NTQ-2: bounded at the platform maximum');
  });
});

test('CNH-2: nothing found is OK; unproven rows are said without a warning; a missing secret warns', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const none = J(h.call('healthDialInPartyVerdict_', [{ tb: 'direct_calls', short: 0 }, { tb: 'inbound_calls', short: 0 }]));
    assert.deepEqual([none.status, none.value, none.hint], ['ok', 'none found', '']);
    const unproven = J(h.call('healthDialInPartyVerdict_', [{ tb: 'inbound_calls', n: LINE, h1: null, h2: null, c: 6 }, { tb: 'inbound_calls', short: 1 }]));
    assert.equal(unproven.status, 'ok');
    assert.equal(unproven.value, 'none found · 6 row(s) with an unproven dial-in (hidden) · 1 extension-length');
    assert.match(unproven.hint, /repairUnprovenDialIns\(\) in cdr-import clears them \(read #104 first/);
  });
  withProps({}, function () {
    const v = J(h.call('healthDialInPartyVerdict_', [{ tb: 'direct_calls', short: 0 }]));
    assert.equal(v.status, 'warn');
    assert.equal(v.value, 'HMAC_SECRET is not set in this project');
    assert.match(v.hint, /every report hides every dial-in number that is not a DIAL_IN_LABELS line/);
    assert.match(v.hint, /Operator State #17/);
  });
});

test('CNH-2: a table that cannot be read is said; one the capture has not created yet is not a fault', function () {
  withProps({ HMAC_SECRET: SECRET }, function () {
    const log = { sql: [], timeouts: [] };
    let rows = h.inExecution(function () {
      return h.ctx.healthDialInPartyProbe_(healthConn({ direct_calls: new Error('boom'), inbound_calls: { cand: [], short: 0 } }, log));
    });
    let v = J(h.inExecution(function () { return h.ctx.healthDialInPartyVerdict_(rows); }));
    assert.equal(v.status, 'warn');
    assert.equal(v.value, 'could not check 1 table(s)');
    assert.match(v.hint, /direct_calls: boom/);
    h.ctx.ncMissingTableError_ = function (m) { return /does not exist/.test(m); };
    try {
      rows = h.inExecution(function () {
        return h.ctx.healthDialInPartyProbe_(healthConn({ direct_calls: new Error('relation "direct_calls" does not exist'), inbound_calls: { cand: [], short: 0 } }, log));
      });
      v = J(h.inExecution(function () { return h.ctx.healthDialInPartyVerdict_(rows); }));
      assert.equal(v.status, 'ok');
    } finally { delete h.ctx.ncMissingTableError_; }
  });
});

// ── the sweep ────────────────────────────────────────────────────────────────

// A dashboard file that reads a stored dial-in either applies the guard or is
// listed here with the reason it needs none. A new reader that ships the
// number on trust fails this test.
const DIAL_IN_READERS_WITHOUT_GUARD = {
  'AgentDay.gs': 'reads it to CLASSIFY a call (their line / a main line) and to look up a DIAL_IN_LABELS label; the number itself never enters its payload',
  'IndividualDirect.gs': 'hands the rows to agentDayDirect_ for the same labels (IRD-1); individual-direct.test.js asserts no number in the whole payload',
};
const GUARD_RE = /dialInShown_\(|dialInVerdict_\(|directCallGuardViaRows_\(|inboundGuardDialInRows_\(/;

test('CNH-1 sweep: every dashboard file that reads a stored dial-in applies the guard, or says why it need not', function () {
  const files = fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); });
  const readers = files.filter(function (f) { return /\bdial_in(_number)?\b/.test(fs.readFileSync(path.join(DASH, f), 'utf8')); });
  assert.ok(readers.length >= 6, 'the sweep found the readers: ' + readers.join(', '));
  readers.forEach(function (f) {
    const src = fs.readFileSync(path.join(DASH, f), 'utf8');
    if (DIAL_IN_READERS_WITHOUT_GUARD[f]) return;
    assert.ok(GUARD_RE.test(src), f + ' reads a stored dial-in (dial_in / dial_in_number) and applies no guard. Show it through '
      + 'Util.gs::dialInShown_ (or the report\'s own guard), or list the file in DIAL_IN_READERS_WITHOUT_GUARD with the reason.');
  });
  Object.keys(DIAL_IN_READERS_WITHOUT_GUARD).forEach(function (f) {
    assert.ok(readers.indexOf(f) !== -1, f + ' no longer reads a dial-in -- drop it from the exemption list');
  });
  // The exempt files' claim: no output key carries the number.
  Object.keys(DIAL_IN_READERS_WITHOUT_GUARD).forEach(function (f) {
    const src = fs.readFileSync(path.join(DASH, f), 'utf8');
    assert.ok(!/\bdialIn\s*:/.test(src) && !/\bdial_in(_number)?\s*:/.test(src), f + ' must not ship the number');
  });
});

test('CNH-1 sweep: every `dialIn:` a dashboard file writes into a payload comes through the guard', function () {
  const files = fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); });
  const sites = [];
  files.forEach(function (f) {
    fs.readFileSync(path.join(DASH, f), 'utf8').split('\n').forEach(function (line, i) {
      if (/^\s*\/\/|^\s*\*/.test(line)) return;
      const m = /\bdialIn\s*:\s*(.+)$/.exec(line);
      if (m) sites.push({ at: f + ':' + (i + 1), rhs: m[1] });
    });
  });
  assert.ok(sites.length >= 3, 'found the payload sites: ' + JSON.stringify(sites));
  sites.forEach(function (s) {
    // Either guarded here, or a copy of a value an earlier guarded shaper produced.
    assert.ok(/dialInShown_\(/.test(s.rhs) || /\b[a-z]\.dialIn\b/.test(s.rhs),
      s.at + ' writes a dial-in into a payload without the guard: ' + s.rhs);
  });
});
