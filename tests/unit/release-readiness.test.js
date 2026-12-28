'use strict';

// ST4 (broad-scan cycle 261, E4): the Health page's RELEASE READINESS section --
// one row per held manager surface (the 6c outbound views #63, the alert
// manager layer #77, coaching #48, callback numbers #95), saying which of its
// preconditions hold. ok = released and sound, or held and ready; muted = held,
// with the next step; warn = a release switch is ON while a precondition fails.
// The page never runs a probe: the two tools record their verdicts
// (outbound-report.test.js / callback-worklist.test.js pin the recorders).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ files: ['SystemHealth.gs'] });
const rows = (s) => JSON.parse(JSON.stringify(h.fn('releaseReadinessRows_')(s)));
const byKey = (list, k) => list.filter(function (r) { return r.key === k; })[0];

const NOW = Date.parse('2026-12-01T15:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();
// Everything held, nothing done.
function base(extra) {
  return Object.assign({
    nowMs: NOW, neonConfigured: true, obGated: true, vettingLast: null, vettingResult: null,
    dcGated: true, dcVettingLast: null, dcVettingResult: null,
    notifyOn: false, alertsTriggerInstalled: true,
    coachingOn: false, coachingTriggerInstalled: false, coachingLast: null, coachingResult: null,
    callbackOn: false, cdrImportIdSet: true, hmacSet: true, callbackLogSheet: true, probeLast: null, probeResult: null,
  }, extra || {});
}

test('ST4: five rows, all held, each naming its next step (muted is never a fault)', function () {
  const r = rows(base({ alertsTriggerInstalled: false }));
  assert.deepEqual(r.map((x) => x.key), ['rel-outbound', 'rel-direct', 'rel-notify', 'rel-coaching', 'rel-callback']);
  assert.match(byKey(r, 'rel-direct').value, /runDirectVettingCheck/);
  assert.ok(r.every((x) => x.status === 'muted'));
  assert.match(byKey(r, 'rel-outbound').value, /runOutboundVettingCheck/);
  assert.match(byKey(r, 'rel-notify').value, /daily alerts trigger/);
  assert.match(byKey(r, 'rel-coaching').value, /arm the weekly engine/);
  assert.match(byKey(r, 'rel-callback').value, /release the outbound views first/);
  r.forEach((x) => assert.match(x.hint, /Operator State #\d+/));
});

test('ST4 outbound: ready only on a recent ok parity; MISMATCH, INCONCLUSIVE and a stale run are not', function () {
  assert.equal(byKey(rows(base({ vettingLast: daysAgo(3), vettingResult: 'ok parity 25 abandons ...' })), 'rel-outbound').status, 'ok');
  ['MISMATCH parity: outbound=25 vs inbound=24', 'INCONCLUSIVE (no abandons)', 'FAILED (outbound served from the sheet copy)', 'ERROR: boom'].forEach(function (res) {
    const row = byKey(rows(base({ vettingLast: daysAgo(3), vettingResult: res })), 'rel-outbound');
    assert.equal(row.status, 'muted', res);
    assert.match(row.value, /release only on ok parity/);
  });
  const stale = byKey(rows(base({ vettingLast: daysAgo(45), vettingResult: 'ok parity 25' })), 'rel-outbound');
  assert.equal(stale.status, 'muted');
  assert.match(stale.value, /45 days old/);
  assert.equal(byKey(rows(base({ neonConfigured: false, vettingLast: daysAgo(1), vettingResult: 'ok parity 1' })), 'rel-outbound').status, 'muted');
  // Released: vetting no longer gates anything.
  assert.equal(byKey(rows(base({ obGated: false })), 'rel-outbound').status, 'ok');
  assert.equal(byKey(rows(base({ obGated: null })), 'rel-outbound').value, 'n/a (probe unavailable)');
});

test('ST4 alert layer and coaching: on with a missing precondition warns; coaching is ready only after a clean armed run', function () {
  assert.equal(byKey(rows(base({ notifyOn: true })), 'rel-notify').status, 'ok');
  assert.equal(byKey(rows(base({ notifyOn: true, alertsTriggerInstalled: false })), 'rel-notify').status, 'warn');
  assert.equal(byKey(rows(base()), 'rel-notify').value, 'ready to switch on');
  const armed = { coachingOn: true, coachingTriggerInstalled: true };
  assert.match(byKey(rows(base(armed)), 'rel-coaching').value, /no armed run recorded/);
  assert.match(byKey(rows(base(Object.assign({ coachingLast: daysAgo(2), coachingResult: 'NOTIFY-FAILED x' }, armed))), 'rel-coaching').value, /NOTIFY-FAILED/);
  const ready = byKey(rows(base(Object.assign({ coachingLast: daysAgo(2), coachingResult: 'ok 3 new' }, armed))), 'rel-coaching');
  assert.equal(ready.status, 'ok');
  assert.match(ready.hint, /gate swap in #48/);
  assert.match(byKey(rows(base({ coachingOn: true })), 'rel-coaching').value, /no weekly trigger/);
});

test('ST4 callback numbers: every term of #95 is checked, and the switch on before release warns', function () {
  const good = { obGated: false, probeLast: daysAgo(1), probeResult: 'GOOD' };
  assert.equal(byKey(rows(base(good)), 'rel-callback').status, 'ok');
  [['cdrImportIdSet', false, /CDR_IMPORT_SS_ID/], ['hmacSet', false, /HMAC_SECRET/], ['callbackLogSheet', false, /setup\(\)/],
   ['probeResult', 'POOR', /must read GOOD/], ['probeLast', null, /no run recorded/], ['probeLast', daysAgo(40), /40 days old/],
  ].forEach(function (c) {
    const o = Object.assign({}, good); o[c[0]] = c[1];
    const row = byKey(rows(base(o)), 'rel-callback');
    assert.equal(row.status, 'muted', c[0]);
    assert.match(row.hint, c[2]);
  });
  const onEarly = byKey(rows(base({ callbackOn: true, probeLast: daysAgo(1), probeResult: 'GOOD' })), 'rel-callback');
  assert.equal(onEarly.status, 'warn', 'the switch alone shows managers nothing until #63 is released');
  assert.match(onEarly.value, /switched on, but: release the outbound views first/);
  assert.equal(byKey(rows(base(Object.assign({ callbackOn: true }, good, { probeLast: daysAgo(90) }))), 'rel-callback').status, 'ok',
    'once on, an old GOOD check is no reason to warn');
});

test('ST4 wiring: the section reads the recorded verdicts, the trigger map and the log sheet, and never runs a probe', function () {
  const added = [];
  // healthReleaseRows_ reads the REAL clock, so these ages count from it: from
  // NOW the check went "too old" 30 days later (STH-7).
  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  h.state.props = {
    NEON_HOST: 'h', OUTBOUND_VETTING_LAST: daysAgo(1), OUTBOUND_VETTING_LAST_RESULT: 'ok parity 9',
    CALLBACK_PROBE_LAST: daysAgo(1), CALLBACK_PROBE_LAST_RESULT: 'GOOD', CDR_IMPORT_SS_ID: 'x', HMAC_SECRET: 's',
    NOTIFY_MANAGER_EDIT: 'true', COACHING_DELIVERY_ENABLED: 'true', COACHING_DELIVERY_LAST: daysAgo(3), COACHING_DELIVERY_LAST_RESULT: 'ok 1',
  };
  h.ctx.openSpreadsheet_ = function () { return makeFakeSpreadsheet({ sheets: { 'Callback Number Log': [['Timestamp']] } }); };
  h.ctx.OUTBOUND_VETTING_GATE_ = true;
  h.fn('healthReleaseRows_')(function (section, key, label, status, value) { added.push({ section: section, key: key, status: status, value: value }); },
    { props: null, neonConfigured: true, installed: { runDailyAlerts_: true, runCoachingDelivery_: true } });
  const r = JSON.parse(JSON.stringify(added));
  assert.ok(r.every((x) => x.section === 'release'));
  assert.equal(byKey(r, 'rel-outbound').status, 'ok', 'held, vetted, ready');
  assert.equal(byKey(r, 'rel-notify').status, 'ok');
  assert.equal(byKey(r, 'rel-coaching').status, 'ok');
  assert.equal(byKey(r, 'rel-callback').status, 'muted', 'ready except that the outbound views are still held');
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'SystemHealth.gs'), 'utf8');
  const i = src.indexOf('function healthReleaseRows_(');
  const body = src.slice(i, src.indexOf('\n}\n', i));
  assert.doesNotMatch(body, /runOutboundVettingCheck\(|probeCallbackNumberLookup\(|getReachableNeonConn_|setProperty/, 'reads only');
});

test('DRL-1: the Direct row -- ready only on a recent ok parity; released reads ok; no probe reads n/a', function () {
  assert.equal(byKey(rows(base({ dcVettingLast: daysAgo(3), dcVettingResult: 'ok parity: 40 agent-days ...' })), 'rel-direct').status, 'ok');
  ['MISMATCH sheet vs Neon 2', 'INCONCLUSIVE (no direct calls in range', 'FAILED (Neon unreachable', 'ERROR: x'].forEach(function (res) {
    const row = byKey(rows(base({ dcVettingLast: daysAgo(3), dcVettingResult: res })), 'rel-direct');
    assert.equal(row.status, 'muted', res);
    assert.match(row.value, /release only on ok parity/);
  });
  const stale = byKey(rows(base({ dcVettingLast: daysAgo(45), dcVettingResult: 'ok parity: 9' })), 'rel-direct');
  assert.equal(stale.status, 'muted');
  assert.match(stale.value, /days old -- re-run it/);
  assert.equal(byKey(rows(base({ dcGated: false })), 'rel-direct').value, 'released to managers');
  assert.equal(byKey(rows(base({ dcGated: null })), 'rel-direct').value, 'n/a (probe unavailable)');
});
