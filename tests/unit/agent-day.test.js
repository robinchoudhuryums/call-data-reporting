'use strict';

// 6d: the agent-day interaction view (AgentDay.gs) — "what did agent X do on
// day Y?".
//
// Three things here are load-bearing and none of them is obvious from the
// payload shape, so they get the bulk of the pins:
//
//  1. THE HORIZON IS THREE TIERS, decided by WHAT CAME BACK. The owner's
//     original 14-day assumption was wrong (that is the Call_Legs REBUILD
//     horizon); journeys live ~90 days and per-call rows ~400. Past the
//     journey horizon the inbound side can only show calls the agent RANG
//     FIRST, and that is unrecoverable — so the tier must be reported
//     honestly rather than silently showing a short list.
//  2. THE `journey LIKE '%name%'` PRE-FILTER IS A SUPERSET. It is a cheap
//     index-free narrowing, not the match. One agent's name inside another's
//     (or inside a queue name) comes back too, and only the exact INV-04
//     check drops it. A row kept on a LIKE hit alone would put someone
//     else's call on this agent's page.
//  3. AUTH IS SERVER-DERIVED FROM THE ROSTER. The client sends a NAME; the
//     dept comes from buildDeptsByAgent_ and goes through the shared
//     assertDeptAccess_ gate. A crossover agent has several homes and ANY of
//     them entitles; an unrostered name has none and is admin-only, because
//     "no home → allow" would make the gate bypassable by misspelling.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// OutboundReport.gs for outboundClassifyRing_ -- the day's unconnected split uses
// the report's own 8 s rule (Batch A).
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'OutboundReport.gs', 'AgentDay.gs'] });

// Objects built inside the vm have a different Object prototype, so strict
// deepEqual reports "same structure but not reference-equal". Round-trip
// through JSON to compare by VALUE, which is what these assertions mean.
const plain = function (v) { return JSON.parse(JSON.stringify(v)); };

function installStubs_() {
  h.ctx.isIsoDate_ = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); };
  h.ctx.getAllDepartments_ = function () { return ['CSR', 'Sales', 'Power']; };
  h.ctx.buildDeptsByAgent_ = function () {
    return {
      'Ann Agent': ['CSR'],
      'Cross Over': ['CSR', 'Sales'],       // two roster homes
      'Sal Seller': ['Sales'],
    };
  };
  h.ctx.resolveUser_ = function () {
    return h.state.testUser || { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales', 'Power'] };
  };
  h.ctx.assertAdmin_ = function () {
    const u = h.ctx.resolveUser_();
    if (!u || u.role !== 'admin') throw new Error('Admin only.');
  };
}
installStubs_();

// ── The tier rule ───────────────────────────────────────────────────────────

test('THE RULE: the tier is decided by what CAME BACK, not by the calendar', function () {
  const tier = h.ctx.agentDayTier_;
  assert.equal(tier(5, true, 2), 'full', 'a journey present is full fidelity, whatever the date');
  assert.equal(tier(5, false, 2), 'degraded', 'capture rows with no journey = first_agent only');
  assert.equal(tier(0, false, 3), 'degraded', 'outbound alone still beats having nothing');
  assert.equal(tier(0, false, 0), 'dqe-only', 'nothing captured -> the DQE slots are the whole story');
});

test('a 200-day-old day with journeys intact reports FULL, not a calendar-guessed degrade', function () {
  // The prune is flag-gated and its horizons are tunable, so a calendar-only
  // tier would apologise for a degrade that never happened.
  assert.equal(h.ctx.agentDayTier_(4, true, 0), 'full');
});

test('degradedReason separates the three reasons a day can be thin', function () {
  const r = h.ctx.agentDayDegradedReason_;
  assert.equal(r({ tier: 'full', ageDays: 500, journeyHorizonDays: 90, captureHorizonDays: 400 }, true),
    null, 'a full day never apologises');
  assert.equal(r({ tier: 'degraded', ageDays: 3, journeyHorizonDays: 90, captureHorizonDays: 400 }, false),
    'neon-down', 'an outage is temporary and must not read as permanent loss');
  assert.equal(r({ tier: 'dqe-only', ageDays: 500, journeyHorizonDays: 90, captureHorizonDays: 400 }, true),
    'before-capture');
  assert.equal(r({ tier: 'degraded', ageDays: 120, journeyHorizonDays: 90, captureHorizonDays: 400 }, true),
    'journey-pruned');
  assert.equal(r({ tier: 'degraded', ageDays: 2, journeyHorizonDays: 90, captureHorizonDays: 400 }, true),
    'not-captured', 'a recent thin day is a quiet day, not a retention problem');
});

test('age arithmetic is UTC, so a DST boundary cannot shift a horizon by a day', function () {
  const age = h.ctx.agentDayAgeDays_;
  assert.equal(age('2026-09-14', '2026-09-15'), 1);
  assert.equal(age('2026-03-01', '2026-03-31'), 30, 'spans the US DST change');
  assert.equal(age('2026-09-15', '2026-09-15'), 0);
  assert.equal(age('2026-09-16', '2026-09-15'), -1, 'a future date is negative, not clamped');
});

// ── Role attribution off the journey ────────────────────────────────────────

const J = function (evs) { return evs; };

test('THE RULE: an agent absent from the journey yields null, so a LIKE false positive is DROPPED', function () {
  // 'Ann Agent' is a substring of nothing here; the call rang ANOTHER agent
  // whose name merely contains it, which is exactly what LIKE returns.
  const role = h.ctx.agentDayInboundRole_(
    J([{ t: '09:00:00', name: 'Ann Agentson', kind: 'leg', missed: true }]), 'Ann Agent');
  assert.equal(role, null,
    'a substring match must not be read as this agent touching the call');
});

test('the strongest role wins when an agent appears on several legs of one call', function () {
  const r = h.ctx.agentDayInboundRole_(J([
    { t: '09:00:00', name: 'Ann Agent', kind: 'leg', missed: true, secs: 12 },
    { t: '09:01:00', name: 'Ann Agent', kind: 'leg', secs: 8 },
    { t: '09:02:00', name: 'Ann Agent', kind: 'answer', talk: 240, secs: 6 },
  ]), 'Ann Agent');
  assert.equal(r.role, 'answered', 'rang -> missed -> answered must read as answered');
  assert.equal(r.talkSec, 240);
});

test('a missed ring outranks a plain ring; a plain ring is the floor', function () {
  assert.equal(h.ctx.agentDayInboundRole_(J([
    { t: '09:00:00', name: 'Ann Agent', kind: 'leg', secs: 4 },
    { t: '09:01:00', name: 'Ann Agent', kind: 'leg', missed: true, secs: 20 },
  ]), 'Ann Agent').role, 'missed');
  assert.equal(h.ctx.agentDayInboundRole_(J([
    { t: '09:00:00', name: 'Ann Agent', kind: 'leg', secs: 4 },
  ]), 'Ann Agent').role, 'rang');
});

test('talk>0 counts as answered even when kind was not stamped "answer"', function () {
  const r = h.ctx.agentDayInboundRole_(J([
    { t: '09:00:00', name: 'Ann Agent', kind: 'leg', talk: 30 },
  ]), 'Ann Agent');
  assert.equal(r.role, 'answered');
});

test('PC-3: a transfer-provenance event is not a leg of THIS call, so the transferring agent is not credited twice', function () {
  // The internal transfer record (inboundCalls.js) is prefixed with the
  // synthetic origin head naming the agent who ANSWERED the customer call --
  // `transfer:true, origin:true`, "not an in-call leg". Pre-PC-3 that agent's
  // day listed the customer call AND this record as answered (talk counted twice).
  const internalRecord = J([
    { t: '09:00:00', name: 'A_Q_CSR', kind: 'queue', transfer: true, origin: true },
    { t: '09:00:30', name: 'Ann Agent', kind: 'answer', talk: 285, transfer: true, origin: true },
    { t: '09:05:20', name: 'A_Q_Billing', kind: 'queue', abandoned: true },
  ]);
  assert.equal(h.ctx.agentDayInboundRole_(internalRecord, 'Ann Agent'), null);
  // ...while a real leg on the same record still counts.
  const withRealLeg = internalRecord.concat([{ t: '09:06:00', name: 'Ann Agent', kind: 'leg', missed: true, secs: 9 }]);
  assert.equal(h.ctx.agentDayInboundRole_(withRealLeg, 'Ann Agent').role, 'missed');
});

test('a queue leg carrying the agent name is not a touch', function () {
  assert.equal(h.ctx.agentDayInboundRole_(J([
    { t: '09:00:00', name: 'A_Q_CSR', kind: 'queue' },
  ]), 'Ann Agent'), null);
  assert.equal(h.ctx.agentDayInboundRole_(null, 'Ann Agent'), null);
  assert.equal(h.ctx.agentDayInboundRole_([], 'Ann Agent'), null);
});

// ── Which rows survive the LIKE pre-filter ──────────────────────────────────

test('THE RULE: a LIKE false positive is DROPPED — it is another agent\u2019s call', function () {
  // No exact journey appearance AND someone else rang it first.
  assert.equal(h.ctx.agentDayKeepRow_(null, 'Ann Agentson', 'Ann Agent'), null);
  assert.equal(h.ctx.agentDayKeepRow_(null, null, 'Ann Agent'), null);
});

test('THE RULE: a journey-pruned day keeps the calls this agent RANG FIRST', function () {
  // This single arm IS the degraded tier. Without it every day past the
  // journey horizon renders EMPTY instead of as a disclosed subset -- which
  // reads as "this agent did nothing", the exact misread 6d exists to avoid.
  const kept = h.ctx.agentDayKeepRow_(null, 'Ann Agent', 'Ann Agent');
  assert.ok(kept, 'a first_agent match must survive a NULLed journey');
  assert.equal(kept.role, 'rang');
  assert.equal(kept.ringSec, null, 'a pruned journey carries no ring time — never guess one');
});

test('an exact journey role always wins over the first_agent fallback', function () {
  const role = { role: 'answered', ringSec: 5, talkSec: 200, order: 2 };
  assert.deepEqual(plain(h.ctx.agentDayKeepRow_(role, 'Someone Else', 'Ann Agent')), plain(role),
    'the journey is the better evidence whenever it exists');
});

// ── Counts + the reconciliation disclosure ──────────────────────────────────

test('counts fold the day by role, keep the two directions apart, and still total the talk', function () {
  const c = h.ctx.agentDayCounts_(
    [{ role: 'answered', talkSec: 100, agentHoldSec: 30, transferredOn: true }, { role: 'missed' }, { role: 'rang' },
     { role: 'answered', talkSec: 50, agentHoldSec: 0, transferredOn: false }],
    [{ connected: true, talkSec: 20, attempts: 2 }, { connected: false, talkSec: 0, ringSec: 3 },
     { connected: false, talkSec: 0, ringSec: 8 }, { connected: false, talkSec: 0, ringSec: null }]);
  assert.deepEqual(plain(c), { inboundTotal: 4, answered: 2, missed: 1, rang: 1,
    outboundTotal: 4, outboundConnected: 1, talkSec: 170,
    inboundTalkSec: 150, outboundTalkSec: 20,
    agentHoldSec: 30, holdCalls: 1, transferredOn: 1,
    outboundAttempts: 5, outboundUnconnectedBrief: 1, outboundUnconnectedReal: 1, outboundUnconnectedUnknown: 1 },
    'an 8 s ring is a REAL attempt (the Outbound report\'s boundary); a missing ring is unknown, not brief');
});

// Owner (2026-10, Batch A): the Agent Day tiles. Hold is the agent's OWN leg
// hold; "transferred" is a later leg, more than a second after their answer,
// that is somebody else's.
test('an answered call is "transferred on" only when a later leg is someone else\'s', function () {
  const role = h.ctx.agentDayInboundRole_;
  const moved = role([
    { t: '10:00:00', name: 'A_Q_CSR', kind: 'queue' },
    { t: '10:00:05', name: 'Ann Agent', kind: 'answer', talk: 120, hold: 15 },
    { t: '10:00:05', name: 'Bob Other', kind: 'leg', missed: true },   // rang in the same second: not a transfer
    { t: '10:02:10', name: 'A_Q_Billing', kind: 'queue' },
  ], 'Ann Agent');
  assert.equal(moved.role, 'answered');
  assert.equal(moved.holdSec, 15, 'the agent\'s own leg hold');
  assert.equal(moved.transferredOn, true);
  const stayed = role([
    { t: '10:00:00', name: 'A_Q_CSR', kind: 'queue' },
    { t: '10:00:05', name: 'Ann Agent', kind: 'answer', talk: 120 },
    { t: '10:00:06', name: 'Bob Other', kind: 'leg', missed: true },   // within the 1 s margin
  ], 'Ann Agent');
  assert.equal(stayed.transferredOn, false);
  assert.equal(stayed.holdSec, 0);
  const missed = role([{ t: '10:00:05', name: 'Ann Agent', kind: 'leg', missed: true },
                       { t: '10:03:00', name: 'Bob Other', kind: 'answer', talk: 60 }], 'Ann Agent');
  assert.equal(missed.transferredOn, undefined, 'only an ANSWERED call can be transferred on by this agent');
  const shaped = h.ctx.agentDayShapeInbound_({ call_id: 'c1', hold_seconds: 90 }, moved);
  assert.equal(shaped.agentHoldSec, 15, 'the call-level hold stays in holdSeconds');
  assert.equal(shaped.holdSeconds, 90);
  assert.equal(shaped.transferredOn, true);
});

// IXT-1: the agent's own attempts to reach a colleague and their consult with
// one happen WHILE they still have the caller -- only the colleague's hand-over
// leg means the call moved on.
test('IXT-1: a consult or a missed attempt is not "transferred on"; the hand-over is', function () {
  const role = h.ctx.agentDayInboundRole_;
  const head = [
    { t: '09:30:00', name: 'A_Q_CSR', kind: 'queue' },
    { t: '09:30:10', name: 'Daniel Rep', kind: 'answer', talk: 900 },
    { t: '09:34:55', name: 'Nash Colleague', kind: 'leg', missed: true, transfer: true, secs: 16, voicemail: true },
    { t: '09:37:54', name: 'Nash Colleague', kind: 'answer', talk: 224, transfer: true, consult: true },
  ];
  assert.equal(role(head, 'Daniel Rep').transferredOn, false, 'attempt + consult only: Daniel still had the caller');
  const handed = head.concat([{ t: '09:41:38', name: 'Nash Colleague', kind: 'answer', talk: 294, secs: 294, transfer: true, handover: true }]);
  assert.equal(role(handed, 'Daniel Rep').transferredOn, true, 'the hand-over leg is the call moving on');
  // An R11-N queue-transfer abandon still counts, as before.
  assert.equal(role([head[0], head[1], { t: '09:40:00', name: 'A_Q_Billing', kind: 'queue', abandoned: true, transfer: true }], 'Daniel Rep').transferredOn, true);
});

test('outbound reads as "not captured" before capture began, with Neon down, or on a dqe-only day', function () {
  const cap = h.ctx.agentDayOutboundCaptured_;
  assert.equal(cap({ neonAvailable: true, tier: 'full' }, '2026-07-10'), true, 'the first captured day counts');
  assert.equal(cap({ neonAvailable: true, tier: 'full' }, '2026-07-09'), false,
    'a full INBOUND day before outbound capture is still not an outbound day');
  assert.equal(cap({ neonAvailable: false, tier: 'full' }, '2026-09-01'), false);
  assert.equal(cap({ neonAvailable: true, tier: 'dqe-only' }, '2026-09-01'), false);
  assert.equal(cap({ neonAvailable: true, tier: 'degraded' }, '2026-09-01'), true,
    'outbound stays exact when only the inbound journey is pruned');
});

test('THE RULE: a short list is DISCLOSED against the daily total, never silently served', function () {
  const rec = h.ctx.agentDayReconcile_;
  // Full tier and the numbers line up -> the page can say so.
  assert.deepEqual(plain(rec({ answered: 7 }, { answered: 7 }, 'full')),
    { checked: true, exact: true, note: null });
  // Full tier, numbers differ -> say why they can legitimately differ.
  const gap = rec({ answered: 5 }, { answered: 7 }, 'full');
  assert.equal(gap.exact, false);
  assert.match(gap.note, /work window/, 'the note must explain the gap, not just report it');
  // Degraded -> the list is a SUBSET by construction, and says so.
  const sub = rec({ answered: 2 }, { answered: 7 }, 'degraded');
  assert.equal(sub.exact, false);
  assert.match(sub.note, /SUBSET/);
  // No DQE row at all -> nothing to check against; claim nothing.
  assert.deepEqual(plain(rec({ answered: 2 }, null, 'full')),
    { checked: false, exact: false, note: null });
});

test('reconcile never claims exact on a degraded day, even when the numbers happen to match', function () {
  const r = h.ctx.agentDayReconcile_({ answered: 7 }, { answered: 7 }, 'degraded');
  assert.equal(r.exact, false,
    'a coincidental match on a subset is not agreement, and saying so would '
    + 'tell a manager the page is complete when it is not');
});

// ── Authorization ───────────────────────────────────────────────────────────

test('THE RULE: the dept is re-derived from the ROSTER, never taken from the client', function () {
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  // A client-supplied department is not even read.
  const s = h.call('agentDayResolve_',
    { agentName: 'Ann Agent', date: '2026-09-14', department: 'Sales' });
  assert.equal(s.dept, 'CSR');
  h.state.testUser = null;
});

test('a CROSSOVER agent is visible to a manager of ANY of their roster homes', function () {
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'Sales', departments: ['Sales'] };
  const s = h.call('agentDayResolve_', { agentName: 'Cross Over', date: '2026-09-14' });
  assert.equal(s.dept, 'Sales', 'the home the manager owns is the one that resolves');
  assert.deepEqual(plain(s.homes), ['CSR', 'Sales'], 'both homes ship, so the client can disclose the crossover');
  h.state.testUser = null;
});

test('a manager owning NONE of the agent’s homes is refused with a real reason', function () {
  h.state.testUser = { email: 'p@x.com', role: 'manager', department: 'Power', departments: ['Power'] };
  assert.throws(function () {
    h.call('agentDayResolve_', { agentName: 'Ann Agent', date: '2026-09-14' });
  }, /Not authorized for this department/);
  h.state.testUser = null;
});

test('THE RULE: an UNROSTERED name is admin-only — no home must never mean "allow"', function () {
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  assert.throws(function () {
    h.call('agentDayResolve_', { agentName: 'Ghost Dialer', date: '2026-09-14' });
  }, /Admin only/);
  // The admin CAN see it, flagged as unrostered so the client can say so.
  h.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR'] };
  const s = h.call('agentDayResolve_', { agentName: 'Ghost Dialer', date: '2026-09-14' });
  assert.equal(s.unrostered, true);
  assert.equal(s.dept, null);
  h.state.testUser = null;
});

test('an all-depts manager reaches any agent; role none and agent are refused', function () {
  h.state.testUser = { email: 'all@x.com', role: 'manager', allDepts: true, departments: ['CSR', 'Sales', 'Power'] };
  assert.equal(h.call('agentDayResolve_', { agentName: 'Sal Seller', date: '2026-09-14' }).dept, 'Sales');
  // The Phase A allowlist: anything that is not admin|manager is out.
  ['none', 'agent'].forEach(function (role) {
    h.state.testUser = { email: 'x@x.com', role: role, departments: [] };
    assert.throws(function () {
      h.call('agentDayResolve_', { agentName: 'Ann Agent', date: '2026-09-14' });
    }, /Not authorized/, 'role ' + role + ' must not reach an agent-day');
  });
  h.state.testUser = null;
});

test('input validation runs before any lookup', function () {
  assert.throws(function () {
    h.call('agentDayResolve_', { agentName: '', date: '2026-09-14' });
  }, /agentName is required/);
  assert.throws(function () {
    h.call('agentDayResolve_', { agentName: 'Ann Agent', date: 'yesterday' });
  }, /YYYY-MM-DD/);
});

// ── Shaping + PHI ───────────────────────────────────────────────────────────

test('THE RULE: no shaped row carries a caller identity', function () {
  const row = h.ctx.agentDayShapeInbound_({
    call_id: 'ic-1', call_start: '09:00:00', entry_queue: 'A_Q_CSR',
    final_queue: 'A_Q_CSR', disposition: 'Answered', wait_seconds: 30,
    hold_seconds: 0, is_internal: false, num_transfers: 0,
    // Fields a caller-targeted shaper would carry — none may survive here.
    caller_hash: 'deadbeef', dial_in_number: '+15551234567',
  }, { role: 'answered', ringSec: 5, talkSec: 200 });
  const json = JSON.stringify(row);
  assert.ok(!/deadbeef/.test(json), 'a caller hash must never reach the client');
  assert.ok(!/5551234567/.test(json), 'a phone number must never reach the client');
  assert.equal(row.role, 'answered');
  assert.equal(row.talkSec, 200);
});

test('the outbound shaper defaults attempts to 1 and keeps a null ring null', function () {
  const r = h.ctx.agentDayShapeOutbound_({
    call_id: 'oc-1', call_start: '10:00:00', connected: true,
    talk_seconds: 90, ring_seconds: null,
  });
  assert.equal(r.attempts, 1, 'a dialled call is at least one attempt');
  assert.equal(r.ringSec, null, 'an unknown ring stays null, never 0 — 0 is a fact');
  assert.equal(r.connected, true);
});

// ── Source pins the shape alone cannot carry ────────────────────────────────

const fs = require('fs');
const path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script',
  'department-dashboard', 'AgentDay.gs'), 'utf8');

test('the response is NOT cached — an agent-keyed payload stays out of the shared cache', function () {
  assert.ok(!/CacheService/.test(SRC),
    'getAgentDay must not cache: the Caller Lookup model. If this ever changes, '
    + 'the key must hash the agent name (INV-36) and carry the freshness tag.');
});

test('the Neon read is LABELLED for the egress ranking (EA-1)', function () {
  // Pin the GUARD too, not just the call: an earlier version of this pin
  // matched happily while the call sat behind `if (false)`.
  assert.match(SRC,
    /if \(typeof neonNoteEgress_ === 'function'\) neonNoteEgress_\(bytes, 'agentDay'\);/,
    'an unlabelled journey-bearing read folds into "other" and the Health '
    + 'gauge loses a whole surface');
});

test('the inbound query keeps BOTH the journey pre-filter and the first_agent arm', function () {
  assert.match(SRC, /journey LIKE \? OR first_agent = \?/,
    'dropping the first_agent arm would make every degraded (journey-pruned) '
    + 'day read as empty rather than as a subset');
  assert.match(SRC, /setString\(2, agentDayLikePattern_\(agentName\)\)/,
    'the agent name must be BOUND, never inlined into SQL');
});

// PCR-5 (broad-scan 2026-09-23): the LIMIT runs before the exact-name filter,
// so a bare '%Ann%' let other agents' rows fill it. The pattern now matches the
// name as a quoted JSON value, with LIKE's wildcards escaped.
test('PCR-5: the journey pattern matches the QUOTED name, escapes LIKE wildcards, and a hit LIMIT flags truncation', function () {
  assert.equal(h.call('agentDayLikePattern_', 'Ann'), '%"Ann"%');
  assert.equal(h.call('agentDayLikePattern_', 'Jo_Ann 100%'), '%"Jo\\_Ann 100\\%"%');
  assert.equal(h.call('agentDayLikePattern_', 'A\\B'), '%"A\\\\\\\\B"%', 'JSON escapes the backslash, LIKE escapes both');
  // "Ann" (quoted) is not a substring of a journey naming only "Anna".
  const likeRe = function (pat) {
    return new RegExp('^' + pat.replace(/\\([\\%_])|([%_])|([.*+?^${}()|[\]])/g, function (m, esc, wild, meta) {
      return esc ? esc.replace(/[\\]/g, '\\\\') : wild ? (wild === '%' ? '.*' : '.') : '\\' + meta;
    }) + '$');
  };
  assert.equal(likeRe(h.call('agentDayLikePattern_', 'Ann')).test('[{"name":"Anna","kind":"ring"}]'), false);
  assert.equal(likeRe(h.call('agentDayLikePattern_', 'Ann')).test('[{"name":"Ann","kind":"answer"}]'), true);
  assert.match(SRC, /if \(cap\.inbound\.length > AGENT_DAY_MAX_CALLS_\) out\.meta\.truncated = true;/,
    'a LIMIT hit is truncation even when the exact filter leaves fewer rows');
});

test('the DQE half goes through the DAL, so DQE_READ_SOURCE is honored', function () {
  assert.match(SRC, /function agentDayFetchDalRows_/);
  assert.match(SRC, /neonFetchDqeRows_/);
  assert.match(SRC, /sheetFetchDqeRows_/);
  assert.match(SRC, /neonDqeRowsUsable_/,
    'the LM2 rule: a reachable-but-empty Neon read is trusted, not fallen back on');
});

// ── The day strip (Batch B: the inline agent panel) ─────────────────────────

const dq = function (dateIso, agent, rung, answered, missed) {
  return { dateIso: dateIso, agent: agent, totalRung: rung, totalAnswered: answered, totalMissed: missed };
};

test('THE RULE: a strip day is ACTIVE on a ring or an outbound call; a zero-ring DQE row is not a day', function () {
  const r = h.call('agentDayStripDays_', [
    dq('2026-09-01', 'Ann Agent', 10, 8, 2),
    dq('2026-09-02', 'Ann Agent', 0, 0, 0),         // on the sheet, never present
    dq('2026-09-03', 'Ann Agent', 0, 0, 0),         // outbound only
    dq('2026-09-03', 'Anna Agent', 9, 9, 0),        // another agent (INV-04 exact)
  ], 'Ann Agent', [{ d: '2026-09-03', n: 4, c: 3 }],
  { outboundAvailable: true, captureStart: '2026-07-10', maxDays: 31 });
  const days = plain(r.days);
  assert.deepEqual(days.map(function (d) { return d.date; }), ['2026-09-03', '2026-09-01'],
    'newest first; the zero-activity day is dropped');
  assert.equal(r.totalActiveDays, 2);
  assert.equal(days[0].rung, 0, 'Anna’s rings must not land on Ann');
  assert.equal(days[0].outbound, 4);
  assert.equal(days[0].outboundConnected, 3);
  assert.equal(days[1].outbound, 0, 'a captured day with no calls is a real 0');
});

test('THE RULE: the strip keeps the 31 MOST RECENT active days and reports how many there were', function () {
  const rows = [];
  for (let i = 1; i <= 40; i++) {
    const d = new Date(Date.UTC(2026, 7, 1 + i)).toISOString().slice(0, 10);
    rows.push(dq(d, 'Ann Agent', 3, 2, 1));
  }
  const r = h.call('agentDayStripDays_', rows, 'Ann Agent', [],
    { outboundAvailable: true, captureStart: '2026-07-10', maxDays: 31 });
  assert.equal(r.days.length, 31);
  assert.equal(r.totalActiveDays, 40, 'the client says "31 of 40", so the cut is never silent');
  assert.equal(r.days[0].date, '2026-09-10', 'the newest day leads');
  assert.equal(r.days[30].date, '2026-08-11', 'the oldest days are the ones left out');
});

test('outbound on an uncaptured day is NULL, never 0 (before capture start, or Neon down)', function () {
  const before = h.call('agentDayStripDays_', [dq('2026-07-01', 'Ann Agent', 5, 5, 0)], 'Ann Agent',
    [{ d: '2026-07-01', n: 9, c: 9 }], { outboundAvailable: true, captureStart: '2026-07-10' });
  assert.equal(before.days[0].outbound, null);
  assert.equal(before.days[0].outboundCaptured, false);
  const down = h.call('agentDayStripDays_', [dq('2026-09-01', 'Ann Agent', 5, 5, 0)], 'Ann Agent',
    [], { outboundAvailable: false, captureStart: '2026-07-10' });
  assert.equal(down.days[0].outbound, null, 'an outage must not read as "placed no calls"');
});

test('getAgentDayStrip: validates, caps the window, and gates through the day view’s own auth', function () {
  h.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  h.ctx.agentDayFetchDalRows_ = function () { return [dq('2026-09-01', 'Ann Agent', 4, 3, 1)]; };
  h.ctx.getDashboardNeonConn_ = function () { return null; };   // Neon down -> inbound-only
  assert.throws(function () { h.call('getAgentDayStrip', { agentName: 'Ann Agent', from: 'x', to: '2026-09-01' }); },
    /YYYY-MM-DD/);
  assert.throws(function () { h.call('getAgentDayStrip', { agentName: 'Ann Agent', from: '2026-09-02', to: '2026-09-01' }); },
    /on or before/);
  assert.throws(function () { h.call('getAgentDayStrip', { agentName: 'Ann Agent', from: '2023-01-01', to: '2026-09-01' }); },
    /capped/, 'SEC-1: a client window is capped');
  assert.throws(function () { h.call('getAgentDayStrip', { agentName: 'Sal Seller', from: '2026-09-01', to: '2026-09-01' }); },
    /Not authorized/, 'a CSR manager cannot strip a Sales-only agent');
  const out = h.call('getAgentDayStrip', { agentName: 'Ann Agent', from: '2026-08-01', to: '2026-09-01' });
  assert.equal(out.meta.department, 'CSR');
  assert.equal(out.meta.outboundAvailable, false);
  assert.equal(out.meta.totalActiveDays, 1);
  assert.equal(out.days[0].outbound, null);
  h.state.testUser = null;
  delete h.ctx.getDashboardNeonConn_;
});

test('a window wholly before outbound capture costs no Neon query', function () {
  let opened = 0;
  h.ctx.getDashboardNeonConn_ = function () { opened++; return null; };
  const r = h.call('agentDayFetchOutboundByDay_', 'Ann Agent', '2026-06-01', '2026-06-30');
  assert.equal(opened, 0);
  assert.equal(r.available, true, 'nothing to read is not an outage');
  delete h.ctx.getDashboardNeonConn_;
});

test('the strip’s Neon read is bound, grouped by day, and LABELLED', function () {
  assert.match(SRC, /AND agent_name = \? GROUP BY call_date/);
  assert.match(SRC, /FROM direct_call_history WHERE call_date BETWEEN \?::date AND \?::date AND agent_name = \?/);
  assert.match(SRC, /neonNoteEgress_\(j \? j\.length : 0, 'agentDay'\)/);
  const body = SRC.slice(SRC.indexOf('\nfunction getAgentDayStrip('));
  assert.ok(body.indexOf('agentDayAuthorize_(') !== -1, 'the strip shares the day view’s entitlement');
  assert.ok(body.indexOf('logReportUsage_') === -1,
    'not usage-logged: the newest day’s getAgentDay call already logs the open');
});

// ── F29 / F33 (broad-scan 2026-10-14) ───────────────────────────────────────
// F29: the day header + strip skipped the queue-split narrowing My Department
// applies to the row the panel hangs from. F33: the DQE read pulled every
// agent's rows (with missed detail, for the strip too) to show one agent.
function freshAgentDay_() {
  const f = loadGas({ files: ['Config.gs', 'Util.gs', 'OutboundReport.gs', 'AgentDay.gs'] });
  // Reuse the suite's stubs on a FRESH context (earlier tests overwrite
  // agentDayFetchDalRows_ on `h` for good).
  ['isIsoDate_', 'getAllDepartments_', 'buildDeptsByAgent_'].forEach(function (k) { f.ctx[k] = h.ctx[k]; });
  f.ctx.resolveUser_ = function () { return f.state.testUser; };
  f.ctx.assertAdmin_ = function () { if (!f.state.testUser || f.state.testUser.role !== 'admin') throw new Error('Admin only.'); };
  f.ctx.getDashboardNeonConn_ = function () { return null; };
  return f;
}

test('F33: the DQE read asks Neon for ONE agent (and the strip skips missed detail) -- unless narrowing needs the roster', function () {
  const f = freshAgentDay_();
  const seen = [];
  f.ctx.getDqeReadSource_ = function () { return 'neon'; };
  f.ctx.neonFetchDqeRows_ = function (a, b, opts) { seen.push(JSON.parse(JSON.stringify(opts))); return [{ agent: 'x' }]; };
  f.ctx.neonDqeRowsUsable_ = function () { return true; };
  let scope = 'off';
  f.ctx.getQueueSplitScope_ = function () { return scope; };
  f.call('agentDayFetchDalRows_', '2026-09-01', '2026-09-01', { agentName: 'Ann Agent' });
  f.call('agentDayFetchDalRows_', '2026-08-01', '2026-09-01', { agentName: 'Ann Agent', missedDetail: false });
  scope = 'dept';
  f.call('agentDayFetchDalRows_', '2026-09-01', '2026-09-01', { agentName: 'Ann Agent' });
  assert.deepEqual(seen, [
    { includeMissedDetail: true, agents: ['Ann Agent'] },
    { includeMissedDetail: false, agents: ['Ann Agent'] },
    { includeMissedDetail: true },
  ], 'narrowing judges a window from the dept ROSTER rows (B-1), so the filter is dropped while it is on');
});

test('F29: the strip and the day view narrow to the row\'s dept when the viewer owns it, else the entitled home', function () {
  const f = freshAgentDay_();
  const narrowed = [];
  f.ctx.agentDayFetchDalRows_ = function () { return [dq('2026-09-01', 'Cross Over', 4, 3, 1)]; };
  f.ctx.applyQueueSplitToRows_ = function (rows, dept, opts) { narrowed.push([dept, !!(opts && opts.narrowSlots)]); return {}; };
  // A manager of both homes, opening the agent from the Sales group.
  f.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR', 'Sales'] };
  f.call('getAgentDayStrip', { agentName: 'Cross Over', from: '2026-08-01', to: '2026-09-01', department: 'Sales' });
  f.call('getAgentDay', { agentName: 'Cross Over', date: '2026-09-01', department: 'Sales' });
  // A dept that is not a roster home of the agent -> the entitled home.
  f.call('getAgentDayStrip', { agentName: 'Cross Over', from: '2026-08-01', to: '2026-09-01', department: 'Power' });
  // A CSR-only manager asking for Sales cannot redirect the narrowing.
  f.state.testUser = { email: 'c@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  f.call('getAgentDayStrip', { agentName: 'Cross Over', from: '2026-08-01', to: '2026-09-01', department: 'Sales' });
  assert.deepEqual(narrowed, [['Sales', false], ['Sales', true], ['CSR', false], ['CSR', false]],
    'strip: counts only; day view: + the missed-ring timeline (narrowSlots)');
  // Unrostered (admin-only): nothing to narrow to.
  f.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales', 'Power'] };
  narrowed.length = 0;
  f.ctx.agentDayFetchDalRows_ = function () { return [dq('2026-09-01', 'Nobody Rostered', 4, 3, 1)]; };
  f.call('getAgentDayStrip', { agentName: 'Nobody Rostered', from: '2026-08-01', to: '2026-09-01' });
  assert.deepEqual(narrowed, []);
});

// QSV-4 (cycle 262, scan F50): the narrowing honoured the requested department
// in a local variable; the exception-day mark, the "their own queue" cue, the
// usage row and meta.department kept the agent's FIRST roster home. A crossover
// agent opened from their second department got that department's figures
// under the other one's labels.
test('QSV-4: a crossover agent opened from their second department is that department throughout', function () {
  const f = freshAgentDay_();
  const seen = { narrow: [], mark: [], usage: [], queues: [] };
  f.ctx.agentDayFetchDalRows_ = function () { return [dq('2026-09-01', 'Cross Over', 4, 3, 1)]; };
  f.ctx.applyQueueSplitToRows_ = function (rows, dept) { seen.narrow.push(dept); return {}; };
  f.ctx.exceptionDayMark_ = function (date, dept) { seen.mark.push(dept); return dept === 'Sales' ? { reason: 'Sales line down' } : null; };
  f.ctx.logReportUsage_ = function (name, dept) { seen.usage.push(name + ':' + dept); };
  f.ctx.inboundQueuesForDept_ = function (dept) { seen.queues.push(dept); return []; };
  f.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR', 'Sales'] };

  const day = plain(f.call('getAgentDay', { agentName: 'Cross Over', date: '2026-09-01', department: 'Sales' }));
  assert.deepEqual(seen.narrow, ['Sales']);
  assert.deepEqual(seen.mark, ['Sales'], 'the exception-day mark is asked for the department on screen (was CSR)');
  assert.deepEqual(day.meta.exceptionDay, { reason: 'Sales line down' });
  assert.deepEqual(seen.usage, ['agentDay:Sales'], 'and the usage row names it');
  assert.deepEqual(seen.queues, ['Sales'], 'and "their own queue" means that department\'s queues');
  assert.equal(day.meta.department, 'Sales');
  assert.deepEqual(day.meta.rosterHomes.slice().sort(), ['CSR', 'Sales'], 'both homes are still listed');

  seen.narrow.length = 0; seen.mark.length = 0;
  const strip = plain(f.call('getAgentDayStrip', { agentName: 'Cross Over', from: '2026-08-01', to: '2026-09-01', department: 'Sales' }));
  assert.deepEqual(seen.narrow, ['Sales']);
  assert.deepEqual(seen.mark, ['Sales']);
  assert.equal(strip.days[0].exceptionDay, 'Sales line down');
  assert.equal(strip.meta.department, 'Sales');

  // Nothing asked for, a department that is not a home, or one the viewer does
  // not own: the entitled home, as before -- the request never widens access.
  const view = function (user, dept) {
    const scope = f.call('agentDayAuthorize_', 'Cross Over');
    return f.call('agentDayViewDept_', scope, dept);
  };
  assert.equal(view(null, undefined), 'CSR');
  assert.equal(view(null, 'Power'), 'CSR');
  // Even a viewer who may open Power: it is not one of this agent's homes.
  f.state.testUser = { email: 'a@x.com', role: 'admin', departments: ['CSR', 'Sales', 'Power'] };
  assert.equal(view(null, 'Power'), 'CSR', 'the department must be a roster home of the agent');
  assert.equal(view(null, 'Sales'), 'Sales');
  f.state.testUser = { email: 'c@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  assert.equal(view(null, 'Sales'), 'CSR', 'a CSR-only manager cannot be moved to Sales by the request');
  f.state.testUser = { email: 's@x.com', role: 'manager', department: 'Sales', departments: ['Sales'] };
  assert.equal(view(null, 'CSR'), 'Sales');
  assert.equal(f.call('agentDayViewDept_', { unrostered: true, dept: null, homes: [] }, 'Sales'), null, 'an unrostered agent has no department');
});

// RC-7 (owner ruling 2026-11-25, scan F15): insurer labels for manager-role and
// up, matching the Missed section; agentDayAuthorize_ has refused every other role.
test('RC-7: insurer labels reach managers on the day view -- the gate is manager-or-admin, not admin-only', function () {
  h.ctx.agentDayRosterMap_ = function () { return {}; };
  const cap = { insurerIn: [{ id: 'c1', n: 'Aetna' }], insurerOut: [{ id: 'o1', n: 'Cigna' }] };
  const open = plain(h.call('agentDayLabelContext_', { agentName: 'Ann Agent', dept: 'CSR' }, cap, true));
  assert.deepEqual(open.inbound.insurer, { c1: 'Aetna' });
  assert.deepEqual(open.outbound.insurer, { o1: 'Cigna' });
  const shut = plain(h.call('agentDayLabelContext_', { agentName: 'Ann Agent', dept: 'CSR' }, cap, false));
  assert.deepEqual(shut.inbound.insurer, {});
  delete h.ctx.agentDayRosterMap_;
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'AgentDay.gs'), 'utf8');
  assert.match(src, /var insurerOk = isAdmin \|\| !!\(scope\.user && scope\.user\.role === 'manager'\);/);
  assert.match(src, /agentDayFetchCapture_\(scope\.agentName, scope\.date, \{ insurer: insurerOk \}\)/);
  assert.match(src, /agentDayLabelContext_\(scope, cap, insurerOk\)/);
  // DRL-1: the direct-call list keeps its OWN gate -- the Direct Calls release switch, not the insurer one.
  assert.match(src, /function agentDayDirectAccess_\(user\) \{\s*var released = typeof directVettingGated_ === 'function' && !directVettingGated_\(\);[\s\S]{0,200}?ok: \(\(!!user && user\.role === 'admin'\) \|\| released\) && !paused/,
    'the admin-only direct-call list keeps its own gate');
  assert.match(src, /var dir = directAccess\.ok \? agentDayDirect_/);
});

// ── DDS-2 (owner 2026-12-29) ──
// A day box carries queue rings AND calls to the agent's own line, each on its
// own labelled line, in every view of the table.
const DIR_ = { dates: { '2026-11-03': true, '2026-11-04': true, '2026-11-05': true, '2026-11-06': true }, rows: [
  { d: '2026-11-03', ai: 2, ax: 1, mi: 3, mx: 0, b: 1 },
  { d: '2026-11-05', ai: 0, ax: 0, mi: 0, mx: 0, b: 2 },   // only rang while busy
  { d: '2026-11-06', ai: 0, ax: 0, mi: 0, mx: 0, b: 0 },   // a stored row with nothing in it
] };

test('DDS-2: direct figures sit beside the queue figures; a direct ring makes a day active; an unimported day is null', function () {
  const r = plain(h.call('agentDayStripDays_', [dq('2026-11-03', 'Ann Agent', 5, 4, 1), dq('2026-11-04', 'Ann Agent', 2, 2, 0), dq('2026-11-07', 'Ann Agent', 1, 1, 0)],
    'Ann Agent', [], { outboundAvailable: true, direct: DIR_ }));
  assert.deepEqual(r.days.map(function (d) { return [d.date, d.answered, d.missed, d.directAnswered, d.directMissed, d.directBusy, d.directAnsweredInt, d.directMissedInt]; }), [
    ['2026-11-07', 1, 0, null, null, null, null, null],   // the import holds nothing for this day: unknown, never 0
    ['2026-11-05', 0, 0, 0, 0, 2, 0, 0],                  // active on a direct ring alone
    ['2026-11-04', 2, 0, 0, 0, 0, 0, 0],                  // imported, nobody rang their line: a real zero
    ['2026-11-03', 4, 1, 3, 3, 1, 2, 3],
  ]);
  assert.equal(r.totalActiveDays, 4, 'an empty stored row is not a day');
});

test('DDS-2: the strip reads the ROW\'s department on the outbound read\'s one connection, and nothing direct while paused', function () {
  const f = freshAgentDay_();
  const asked = [];
  let opened = 0, closed = 0;
  f.ctx.agentDayFetchDalRows_ = function () { return []; };
  f.ctx.directVettingGated_ = function () { return false; };
  let paused = false;
  f.ctx.reportPausedFor_ = function (k, u) { return k === 'direct' && paused && u.role !== 'admin'; };
  f.ctx.exceptionDayMark_ = function (d) { return d === '2026-11-05' ? { reason: 'Outage' } : null; };
  f.ctx.getDashboardNeonConn_ = function () {
    opened++;
    return { prepareStatement: function (sql) {
      const bound = [], direct = /direct_call_history/.test(sql);
      return { setString: function (i, v) { bound[i - 1] = v; }, close: function () {},
        executeQuery: function () { if (direct) asked.push([/AND department = \?/.test(sql), bound.slice()]);
          let n = 0; return { next: function () { return n++ === 0; }, close: function () {},
            getString: function () { return JSON.stringify(direct ? { rows: DIR_.rows, dates: Object.keys(DIR_.dates) } : []); } }; } };
    }, close: function () { closed++; } };
  };
  f.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR', 'Sales'] };
  const req = { agentName: 'Cross Over', from: '2026-11-01', to: '2026-11-30', department: 'Sales' };
  const out = plain(f.call('getAgentDayStrip', req));
  assert.deepEqual(asked[0], [true, ['2026-11-01', '2026-11-30', 'Cross Over', 'Sales', '2026-11-01', '2026-11-30']]);
  assert.deepEqual([opened, closed], [1, 1], 'one connection for both reads, closed');
  assert.deepEqual([out.meta.directAvailable, out.meta.directPaused, out.meta.totalActiveDays], [true, false, 2]);
  assert.equal(out.days[0].exceptionDay, 'Outage');
  // A row filed under a department that is not a roster home: every department
  // the agent has rows under, rather than a home's zeros.
  f.call('getAgentDayStrip', Object.assign({}, req, { department: 'Power' }));
  assert.deepEqual(asked[1], [false, ['2026-11-01', '2026-11-30', 'Cross Over', '2026-11-01', '2026-11-30']]);
  paused = true;   // #99
  const p = plain(f.call('getAgentDayStrip', req));
  assert.equal(asked.length, 2, 'nothing direct is read for a manager while paused');
  assert.deepEqual([p.days.length, p.meta.directPaused, p.meta.directAvailable], [0, true, false]);
});

test('DDS-2: with Neon down the direct counts come from the sheet copy; neither readable is null, never 0', function () {
  const f = freshAgentDay_();   // Neon null
  f.state.testUser = { email: 'm@x.com', role: 'manager', department: 'CSR', departments: ['CSR'] };
  f.ctx.directVettingGated_ = function () { return false; };
  f.ctx.agentDayFetchDalRows_ = function () { return [dq('2026-11-03', 'Ann Agent', 5, 4, 1)]; };
  const row = function (dept, agent) {
    return { date: '2026-11-03', dept: dept, agent: agent, ibIntAnswered: 1, ibExtAnswered: 2, ibIntMissedFree: 3, ibExtMissedFree: 4,
      ibIntMissedBusy: 5, ibExtMissedBusy: 6 };
  };
  f.ctx.directCallSheetRows_ = function () {
    return { rows: [row('CSR', 'Ann Agent'), row('Sales', 'Ann Agent'), row('CSR', 'Bob')], present: { '2026-11-03': true } };
  };
  const req = { agentName: 'Ann Agent', from: '2026-11-01', to: '2026-11-30', department: 'CSR' };
  const pick = function (d) { return [d.answered, d.missed, d.directAnswered, d.directMissed, d.directBusy, d.directAnsweredInt, d.directMissedInt]; };
  assert.deepEqual(plain(f.call('getAgentDayStrip', req)).days.map(pick), [[4, 1, 3, 7, 11, 1, 3]]);
  f.ctx.directCallSheetRows_ = function () { return null; };
  const out = plain(f.call('getAgentDayStrip', req));
  assert.equal(out.meta.directAvailable, false);
  assert.deepEqual(out.days.map(pick), [[4, 1, null, null, null, null, null]]);
});
