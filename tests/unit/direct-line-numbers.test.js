'use strict';

// DLN-1 (owner 2026-12-15): "why does a person show more than one direct-line
// number?" probeDirectLineNumbers (DirectCallReport.gs) is a READ-ONLY,
// admin, editor-run probe: it re-applies the Direct report's own "their
// direct line" rule (directCallViaRows_, DID-2 / RC-2) to every outside
// work-window call, so its per-person numbers are the CSV's DID-4 list, then
// labels each number of a person with two or more by its likely cause.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'NeonRead.gs', 'DirectCallReport.gs'],
});
const J = (x) => JSON.parse(JSON.stringify(x));

const r = (agent, num, n, first, last, over) => Object.assign(
  { agent: agent, dept: 'CSR', via: 'straight', num: num, n: n, first: first, last: last, samples: [agent + '-' + num] },
  over || {});

test('DLN-1: the class rule is the report CASE, clause by clause', function () {
  const C = (via, d, labels, main) => h.call('dlnClass_', via, d, labels || {}, main || {});
  assert.equal(C(null, '15551230000'), 'unsplit', 'captured before DID-1');
  assert.equal(C('colleague', '15551230000'), 'colleague');
  assert.equal(C('menu', '15551230000'), 'main');
  assert.equal(C('straight', ''), 'unsplit', 'RC-2: no dial-in recorded is unknown');
  assert.equal(C('straight', null), 'unsplit');
  assert.equal(C('straight', '18005550000', { 18005550000: true }), 'main', 'a DIAL_IN_LABELS key');
  assert.equal(C('straight', '18005550000', {}, { 18005550000: true }), 'main', 'seen with a menu step');
  assert.equal(C('straight', '15551230000'), 'line');
});

test('DLN-1: the probe and the report read the same main-line set and the same CASE (drift pin)', function () {
  const seen = [];
  const conn = {
    createStatement: () => ({
      executeQuery: (sql) => { seen.push(sql); let n = 0; return { next: () => n++ === 0, getString: () => '[]', close() {} }; },
      close() {},
    }),
  };
  h.call('directCallViaRows_', conn, { companyView: true }, '2026-12-01', '2026-12-10');
  const reportSql = seen[0];
  const src = h.ctx.probeDirectLineNumbers.toString();
  const mCte = /WITH m AS \(SELECT DISTINCT to_jsonb\(d\)->>'dial_in' AS n FROM direct_calls d WHERE to_jsonb\(d\)->>'via' = 'menu' AND COALESCE\(to_jsonb\(d\)->>'dial_in', ''\) <> '' AND d\.call_date >= '2026-12-10'::date - 120\)/;
  assert.match(reportSql, mCte, 'the report\'s main-line CTE (if this moves, move the probe with it)');
  for (const frag of ["to_jsonb(d)->>'via' = 'menu'", "COALESCE(to_jsonb(d)->>'dial_in', '') <> ''",
    "'::date - \" + DIRECT_VIA_MAIN_LOOKBACK_DAYS", "c.direction = 'in' AND c.side = 'ext' AND c.in_window", 'dcExcSql_(from, to, null)']) {
    assert.ok(src.includes(frag), 'the probe carries the same clause: ' + frag);
  }
  assert.match(reportSql, /WHEN j\.via IS NULL THEN 'unsplit' WHEN j\.via = 'colleague' THEN 'colleague' WHEN j\.via = 'menu' THEN 'main' WHEN COALESCE\(j\.dial_in, ''\) = '' THEN 'unsplit' WHEN j\.dial_in = ANY\(ARRAY\[\]::text\[\]\) OR j\.dial_in IN \(SELECT n FROM m\) THEN 'main' ELSE 'line' END/,
    'the report CASE dlnClass_ mirrors -- change both together');
});

test('DLN-1: one number per person is not listed; a second is labelled by cause', function () {
  const a = J(h.call('dlnAnalyze_', [
    r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
    r('Bob', '15550000002', 30, '2026-10-01', '2026-12-10'),
  ], [], []));
  assert.equal(a.single, 2);
  assert.equal(a.multi, 0);
  assert.deepEqual(a.people, []);
});

test('DLN-1: shared line -- reached 3+ people (any route), so every person sees it as shared', function () {
  const a = J(h.call('dlnAnalyze_', [
    r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
    r('Ann', '18885550000', 6, '2026-10-02', '2026-12-09'),
    r('Bob', '18885550000', 5, '2026-10-02', '2026-12-09'),
    r('Cal', '18885550000', 4, '2026-10-02', '2026-12-09', { via: 'colleague' }),
  ], [], []));
  assert.equal(a.multi, 1, 'only Ann has two line numbers');
  assert.equal(a.single, 1, 'Bob has one; Cal\'s call came via a colleague, so it is not a line call');
  const ann = a.people[0];
  assert.equal(ann.agent, 'Ann');
  assert.deepEqual(ann.numbers.map((e) => [e.number, e.cause, e.people]),
    [['15550000001', 'own', 1], ['18885550000', 'shared-line', 3]]);
  assert.deepEqual(a.sharedLines, [{ number: '18885550000', people: 3, calls: 15 }]);
  assert.match(h.call('dlnNote_', ann.numbers[1]), /reached 3 people, none taking most of its calls -- a company line ringing straight; add it to DIAL_IN_LABELS unless it is someone's own DID/);
});

test('DLN-4: a personal DID colleagues cover now and then is the owner\'s, never a shared line', function () {
  // The live shape (2026-12-16): Susan's own DID took 128 of 131 calls; three
  // colleagues answered the rest. Reaching 3+ people alone used to make it a
  // shared line and a DIAL_IN_LABELS candidate.
  const a = J(h.call('dlnAnalyze_', [
    r('Susan', '12544515283', 128, '2026-09-18', '2026-12-14'),
    r('Susan', '14842192959', 1, '2026-12-03', '2026-12-03'),
    r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
    r('Ann', '12544515283', 1, '2026-11-02', '2026-11-02'),
    r('Bob', '15550000002', 30, '2026-10-01', '2026-12-10'),
    r('Bob', '12544515283', 1, '2026-11-03', '2026-11-03'),
    r('Cal', '12544515283', 1, '2026-11-04', '2026-11-04'),
  ], [], []));
  assert.deepEqual(a.sharedLines, [], 'no DIAL_IN_LABELS candidate');
  assert.equal(a.causeCounts['shared-line'], 0);
  const by = {};
  a.people.forEach((p) => { by[p.agent] = p.numbers.map((e) => [e.number, e.cause, e.otherPerson]); });
  assert.deepEqual(by.Susan[0], ['12544515283', 'own', null], 'the owner sees it as their own');
  assert.deepEqual(by.Ann[1], ['12544515283', 'someone-else', 'Susan'], 'a colleague sees it as Susan\'s');
  assert.deepEqual(by.Bob[1], ['12544515283', 'someone-else', 'Susan']);
});

test('DLN-1: two people about equally is shared too (nobody dominates); a clear owner is not', function () {
  const even = J(h.call('dlnAnalyze_', [
    r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
    r('Ann', '15550000009', 5, '2026-10-01', '2026-12-10'),
    r('Bob', '15550000009', 4, '2026-10-01', '2026-12-10'),
  ], [], []));
  assert.equal(even.people[0].numbers[1].cause, 'shared-line');
  assert.match(h.call('dlnNote_', even.people[0].numbers[1]), /about equally/);
});

test('DLN-1: a number that mostly reaches someone else is THEIR line (forward / covering), named', function () {
  const a = J(h.call('dlnAnalyze_', [
    r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
    r('Ann', '15550000002', 3, '2026-11-20', '2026-11-22'),
    r('Bob', '15550000002', 30, '2026-10-01', '2026-12-10'),
  ], [], []));
  const ann = a.people.find((p) => p.agent === 'Ann');
  assert.deepEqual(ann.numbers.map((e) => [e.number, e.cause, e.otherPerson]),
    [['15550000001', 'own', null], ['15550000002', 'someone-else', 'Bob']]);
  assert.equal(a.people.find((p) => p.agent === 'Bob'), undefined, 'Bob still owns one number');
  assert.equal(a.causeCounts['someone-else'], 1);
  assert.match(h.call('dlnNote_', ann.numbers[1]), /mostly reaches Bob/);
});

test('DLN-1: their own two numbers -- non-overlapping dates are a change, overlapping a second DID', function () {
  const changed = J(h.call('dlnAnalyze_', [
    r('Ann', '15550000001', 40, '2026-11-01', '2026-12-10'),
    r('Ann', '15550000003', 12, '2026-09-15', '2026-10-30'),
  ], [], []));
  assert.deepEqual(changed.people[0].numbers.map((e) => e.cause), ['own', 'changed']);
  assert.match(h.call('dlnNote_', changed.people[0].numbers[1]), /used 2026-09-15\.\.2026-10-30, not overlapping their own number -- a number change/);

  const second = J(h.call('dlnAnalyze_', [
    r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
    r('Ann', '15550000003', 12, '2026-10-15', '2026-11-30'),
  ], [], []));
  assert.deepEqual(second.people[0].numbers.map((e) => e.cause), ['own', 'second']);
  assert.match(h.call('dlnNote_', second.people[0].numbers[1]), /second DID/);
});

test('DLN-1: a labelled or menu-seen number never counts as a direct line, exactly as in the report', function () {
  const rows = [
    r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
    r('Ann', '18005550000', 9, '2026-10-01', '2026-12-10'),
    r('Ann', '18005551111', 9, '2026-10-01', '2026-12-10'),
  ];
  const a = J(h.call('dlnAnalyze_', rows, ['18005550000'], ['18005551111']));
  assert.equal(a.multi, 0);
  assert.equal(a.single, 1);
});

test('DLN-1: a person\'s merged rows add up, keep the widest dates and cap the sample ids', function () {
  const a = J(h.call('dlnAnalyze_', [
    r('Ann', '15550000001', 30, '2026-10-05', '2026-12-01', { outcome: 'answered', samples: ['a1', 'a2'] }),
    r('Ann', '15550000001', 10, '2026-10-01', '2026-12-10', { samples: ['a2', 'a3', 'a4'] }),
    r('Ann', '15550000003', 2, '2026-10-01', '2026-10-02', { via: 'straight' }),
    r('Ann', '15550000003', 1, '2026-10-01', '2026-10-01', { via: 'menu' }),
  ], [], []));
  const own = a.people[0].numbers[0];
  assert.deepEqual([own.calls, own.first, own.last], [40, '2026-10-01', '2026-12-10']);
  assert.deepEqual(own.samples, ['a1', 'a2', 'a3'], 'DLN_SAMPLES_ caps, de-duplicated');
  assert.equal(a.people[0].lineCalls, 42, 'a menu call is not a direct-line call');
});

test('DLN-1: the window -- explicit values win, the default ends at the data (never past yesterday), a bad one throws', function () {
  const props = (o) => ({ getProperty: (k) => (o || {})[k] || null });
  const now = Date.parse('2026-12-15T18:00:00Z');
  assert.deepEqual(J(h.call('dlnWindow_', props(), now, '2026-12-10')), { from: '2026-09-12', to: '2026-12-10' });
  assert.deepEqual(J(h.call('dlnWindow_', props(), now, '2026-12-15')).to, '2026-12-14', 'a partial today is never the end');
  assert.deepEqual(J(h.call('dlnWindow_', props({ DIRECT_NUMBERS_FROM: '2026-11-01', DIRECT_NUMBERS_TO: '2026-11-30' }), now, '2026-12-10')),
    { from: '2026-11-01', to: '2026-11-30' });
  assert.throws(() => h.call('dlnWindow_', props({ DIRECT_NUMBERS_FROM: '2026-12-01', DIRECT_NUMBERS_TO: '2026-11-01' }), now, null), /DIRECT_NUMBERS_FROM/);
});

test('DLN-1: end to end -- admin-gated, read-only, metered, and the result line counts the causes', function () {
  const sqls = [];
  const egress = [];
  const payload = {
    main: ['18005551111'],
    rows: [
      r('Ann', '15550000001', 40, '2026-10-01', '2026-12-10'),
      r('Ann', '15550000002', 3, '2026-11-20', '2026-11-22'),
      r('Bob', '15550000002', 30, '2026-10-01', '2026-12-10'),
    ],
  };
  let gated = false;
  h.ctx.assertAdmin_ = () => { gated = true; };
  h.ctx.neonNoteEgress_ = (n, label) => { egress.push(label); };
  h.ctx.getDashboardNeonConn_ = () => ({
    createStatement: () => ({
      setQueryTimeout: queryTimeout(),
      executeQuery: (sql) => {
        sqls.push(sql);
        const v = /^SELECT max\(call_date\)/.test(sql) ? '2026-12-10' : JSON.stringify(payload);
        let n = 0; return { next: () => n++ === 0, getString: () => v, close() {} };
      },
      close() {},
    }),
    close() {},
  });
  const out = J(h.call('probeDirectLineNumbers'));
  assert.ok(gated, 'admin-gated');
  assert.match(out.result, /^OK 2026-09-12\.\.2026-12-10: 1 of 2 people show more than one number -- shared-line 0, someone-else 1, changed 0, second 0$/);
  assert.equal(out.people[0].numbers[1].otherPerson, 'Bob');
  assert.deepEqual(egress, ['direct-numbers', 'direct-numbers'], 'both reads metered: the latest date and the calls');
  for (const s of sqls) assert.doesNotMatch(s, /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)\b/i, 'read-only');
  assert.match(sqls[1], /c\.outcome IN \('answered', 'missed_free', 'missed_busy'\)/, 'the outcomes the report counts');
  // DLN-2: the live run failed with "Invalid argument" while the query used an
  // array slice; samples now come from a row_number() filter.
  assert.doesNotMatch(sqls[1], /\)\)\[1:/, 'no array slice in the calls query');
  assert.match(sqls[1], /row_number\(\) OVER \(PARTITION BY c\.agent_name, c\.department, j\.via, j\.dial_in/);
  assert.match(sqls[1], /FILTER \(WHERE rn <= 3\)/, 'DLN_SAMPLES_ sample ids per group');
});

test('DLN-2: a failure names the step it happened at', function () {
  h.ctx.assertAdmin_ = () => {};
  let calls = 0;
  h.ctx.getDashboardNeonConn_ = () => ({
    createStatement: () => ({
      setQueryTimeout: queryTimeout(),
      executeQuery: () => {
        if (++calls === 2) throw new Error('Invalid argument');
        let n = 0; return { next: () => n++ === 0, getString: () => '2026-12-10', close() {} };
      },
      close() {},
    }),
    close() {},
  });
  assert.equal(J(h.call('probeDirectLineNumbers')).result, 'FAILED at calls query (Invalid argument)');
  calls = 1;   // the latest-date read is call 2 now
  assert.equal(J(h.call('probeDirectLineNumbers')).result, 'FAILED at latest-date read (Invalid argument)');
});

test('DLN-3: a refused setQueryTimeout on the calls read is logged and reported, never fatal', function () {
  h.ctx.assertAdmin_ = () => {};
  h.ctx.neonNoteEgress_ = () => {};
  let calls = 0;
  h.ctx.getDashboardNeonConn_ = () => ({
    createStatement: () => ({
      setQueryTimeout() { throw new Error('Invalid argument'); },
      executeQuery: () => {
        const v = ++calls === 1 ? '2026-12-10' : JSON.stringify({ main: [], rows: [] });
        let n = 0; return { next: () => n++ === 0, getString: () => v, close() {} };
      },
      close() {},
    }),
    close() {},
  });
  const out = J(h.call('probeDirectLineNumbers'));
  assert.match(out.result, /^INCONCLUSIVE/, 'the read still ran: ' + out.result);
  assert.equal(out.timeoutRefused, 'Invalid argument');
});

test('DLN-1: Neon unreachable is a FAILED line, never a throw', function () {
  h.ctx.assertAdmin_ = () => {};
  h.ctx.getDashboardNeonConn_ = () => null;
  assert.match(J(h.call('probeDirectLineNumbers')).result, /^FAILED \(Neon unreachable\)/);
});
