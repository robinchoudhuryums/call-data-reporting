/**
 * RingCentral call log -> 8x8 Raw Data rows (batch R2a). NOT WIRED INTO THE IMPORT.
 *
 * Two steps, so the source of a call can change without touching the rows:
 *   rcReadCall_     one Detailed call-log record -> a NEUTRAL call: the steps
 *                   it went through (menu / queue / person) and whose phone
 *                   rang on each step;
 *   rcCallRows_     a neutral call -> the 8x8 leg tree every reader expects:
 *                   the main call's legs, plus one "CallQueue" ring row per
 *                   person a queue rang.
 *
 * Rules measured on two real days (docs/ringcentral-migration-plan.md §8):
 *   - "Accepted" is not "answered": menus and queues accept every call. A call
 *     is answered only when a PERSON's phone leg connected.
 *   - One leg per DEVICE. A person with three devices rang once; a device that
 *     is offline never rang. The same person rung again later IS a second ring
 *     (8x8 writes one row per ring too).
 *   - Leg numbers are by ROLE, because calcQcdReport keys on them: menus 1-2,
 *     the first queue always 3, whatever follows 4, 5, ...
 *   - A queue RingCentral has but this project does not recognize ("IVR
 *     Introduction") is a routing step, i.e. a menu -- and is NAMED, so a real
 *     queue missing from the config cannot hide there.
 *   - A shape with no proven reading is REFUSED by name and counted, never
 *     guessed (transfers, colleague-to-colleague, voicemail, two answers ...).
 *
 * THE CALL LOG HAS NO RING / TALK / HOLD SPLIT: an answered phone's leg starts
 * when it starts RINGING. The seconds come from `opts.timesOf` (the Call
 * Records export carries them); without them the whole leg is written as talk
 * and the call is counted in `noTimes`. A wired import must refuse those.
 *
 * Nothing here prints a caller's number, name or call id.
 */

var RC_RANG_NOT_ANSWERED_ = { 'No Answer': true, 'Stopped': true, 'Missed': true, 'Declined': true, 'Hang Up': true, 'Answered Not Accepted': true };
var RC_RANG_ANSWERED_ = { 'Call connected': true, 'Accepted': true };
var RC_NEVER_RANG_ = 'IP Phone Offline';
var RC_RING_LEGS_ = { PstnToSip: true, FindMe: true, FollowMe: true };
var RC_OUT_LEGS_ = { SipToPstnMetered: true, SipToPstnUnmetered: true };
var RC_OUT_FAILED_ = { 'Hang Up': true, 'No Answer': true, 'Busy': true, 'Declined': true, 'Rejected': true, 'Wrong Number': true,
  'Missed': true, 'Stopped': true, 'Call Failed': true, 'Call Failure': true };
var RC_PLAIN_ACTIONS_ = { 'Phone Call': true, 'VoIP Call': true, 'FindMe': true, 'FollowMe': true };
var RC_SAME_MOMENT_MS_ = 2000;   // devices of one person are dialed within a second or two

function rcLegMs_(x) { return Date.parse(rcStr_(x && x.startTime)); }
function rcLegSec_(x) {
  var ms = x && x.durationMs;
  return Math.max(0, Math.round(ms != null && !isNaN(ms) ? ms / 1000 : Number(x && x.duration) || 0));
}

/** PURE. One ring per person per moment: overlapping device legs merge, a later re-ring stays. */
function rcMergeRings_(rings) {
  var out = [];
  rings.slice().sort(function (a, b) { return a.startMs - b.startMs; }).forEach(function (r) {
    var same = out.filter(function (o) {
      return o.user === r.user && (r.startMs - o.startMs <= RC_SAME_MOMENT_MS_ || r.startMs < o.startMs + o.sec * 1000);
    })[0];
    if (!same) { out.push({ user: r.user, name: r.name, ext: r.ext, startMs: r.startMs, sec: r.sec, answered: r.answered }); return; }
    // The answering device's own timing wins; otherwise the ring lasts as long as its longest device.
    if (r.answered && !same.answered) { same.answered = true; same.startMs = r.startMs; same.sec = r.sec; }
    else if (r.answered === same.answered) same.sec = Math.max(same.sec, Math.round((r.startMs - same.startMs) / 1000) + r.sec);
  });
  return out;
}

/**
 * PURE. One Detailed record -> { out, why, call }.
 *   out: 'call' | 'sister' | 'fax' | 'rejected' | 'refused' (`why` says which shape)
 *   call: { id, kind: 'inbound'|'outbound', startMs, sec, outside, outsideName, dialed,
 *           person (outbound), answered (outbound),
 *           steps: [{ kind: 'menu'|'queue'|'person', name, ext, startMs, sec, rings, routing }] }
 * opts.isQueue(name): is this one of our department queues?
 */
function rcReadCall_(c, extById, opts) {
  var no = function (why) { return { out: 'refused', why: why }; };
  var ext = function (id) { return id != null ? extById[String(id)] || null : null; };
  var kindOf = function (x) { return x ? RC_API_KIND_[x.type] || rcSafeText_(x.type) || 'unknown kind' : ''; };
  var facts = rcApiCallFacts_(c, extById);
  if (facts.sister) return { out: 'sister' };
  if (facts.fax || c.type === 'Fax') return { out: 'fax' };
  if (c.direction === 'Inbound' && (c.result === 'Rejected' || c.result === 'Blocked')) return { out: 'rejected' };

  var legs = c.legs || [], startMs = rcLegMs_(c), i;
  if (isNaN(startMs)) return no('no readable start time');
  if (!legs.length) return no('no legs');
  if (facts.warm || facts.blind) return no('a transfer');
  for (i = 0; i < legs.length; i++) {
    if (legs[i].transferee || legs[i].transferTarget) return no('a transfer');
    if (!RC_PLAIN_ACTIONS_[legs[i].action]) return no('an action not seen before: ' + (rcSafeText_(legs[i].action) || '(blank)'));
    if (isNaN(rcLegMs_(legs[i]))) return no('no readable start time');
  }
  var id = rcStr_(c.telephonySessionId) || rcStr_(c.id);
  if (!id) return no('no call id');
  var from = c.from || {}, to = c.to || {};
  var call = { id: id, startMs: startMs, sec: rcLegSec_(c), steps: [] };

  if (c.direction === 'Outbound') {
    if (legs.length !== 1 || !RC_OUT_LEGS_[legs[0].legType]) return no('an outgoing call with more than its own leg');
    var who = ext(from.extensionId) || ext((legs[0].extension || {}).id);
    if (kindOf(who) !== 'USER') return no('an outgoing call with no known person');
    if (to.extensionId != null || (to.extensionNumber && !to.phoneNumber)) return no('one colleague calling another');
    if (!rcNumber_(to.phoneNumber)) return no('an outgoing call with no number');
    var ok = RC_RANG_ANSWERED_[c.result];
    if (!ok && !RC_OUT_FAILED_[c.result]) return no('an outgoing result not seen before: ' + (rcSafeText_(c.result) || '(blank)'));
    call.kind = 'outbound';
    call.outside = rcNumber_(to.phoneNumber);
    call.outsideName = rcStr_(to.name);
    call.person = { user: String(who.id), name: rcStr_(who.name), ext: rcStr_(who.extensionNumber) };
    call.answered = !!ok;
    return { out: 'call', call: call };
  }
  if (c.direction !== 'Inbound') return no('no direction');
  if (from.extensionId != null || (from.extensionNumber && !from.phoneNumber)) return no('one colleague calling another');

  call.kind = 'inbound';
  call.outside = rcNumber_(from.phoneNumber);
  call.outsideName = rcStr_(from.name);
  call.dialed = rcNumber_(to.phoneNumber);

  // Steps the call went through, then whose phone rang.
  var rings = [];
  for (i = 0; i < legs.length; i++) {
    var l = legs[i], own = ext((l.extension || {}).id);
    if (l.master && l.legType === 'Accept') continue;                // the whole call, not a step
    if (l.legType === 'Accept') {
      var t = ext((l.to || {}).extensionId) || own, k = kindOf(t);
      if (!t) return no('a step on an extension RingCentral\'s list does not have');
      if (t.type === 'Site') continue;                               // 0 s bookkeeping
      if (l.result === 'Voicemail') return no('went to voicemail');
      if (k !== 'QUEUE' && k !== 'MENU' && k !== 'USER') return no('a step through a ' + k);
      var dept = k === 'QUEUE' && opts.isQueue(rcStr_(t.name));
      call.steps.push({ kind: dept ? 'queue' : k === 'USER' ? 'person' : 'menu', routing: k === 'QUEUE' && !dept,
        user: k === 'USER' ? String(t.id) : '', name: rcStr_(t.name), ext: rcStr_(t.extensionNumber),
        startMs: rcLegMs_(l), sec: rcLegSec_(l), result: rcStr_(l.result), rings: [] });
      continue;
    }
    if (RC_OUT_LEGS_[l.legType]) return no('one call holding both its outgoing and its incoming side');
    if (!RC_RING_LEGS_[l.legType]) return no('a leg type not seen before: ' + (rcSafeText_(l.legType) || '(blank)'));
    if (l.result === RC_NEVER_RANG_) continue;
    if (!RC_RANG_ANSWERED_[l.result] && !RC_RANG_NOT_ANSWERED_[l.result]) return no('a ring result not seen before: ' + (rcSafeText_(l.result) || '(blank)'));
    var u = kindOf(own) === 'USER' ? own : ext((l.from || {}).extensionId);
    if (kindOf(u) !== 'USER') return no('a ring with no known person');
    rings.push({ user: String(u.id), name: rcStr_(u.name), ext: rcStr_(u.extensionNumber), startMs: rcLegMs_(l), sec: rcLegSec_(l),
      answered: !!RC_RANG_ANSWERED_[l.result] });
  }
  if (c.result === 'Voicemail') return no('went to voicemail');
  // Same-second steps keep the log's own order.
  call.steps = call.steps.map(function (s, n) { s.n = n; return s; }).sort(function (a, b) { return a.startMs - b.startMs || a.n - b.n; });

  for (i = 0; i < rings.length; i++) {
    var at = call.steps.filter(function (s) { return s.startMs <= rings[i].startMs + 999; }).pop();
    if (!at || at.kind === 'menu') {
      return no(at && at.routing ? 'a queue this project does not recognize rang people: ' + rcSafeText_(at.name, 60) : 'a phone rang outside any queue or person');
    }
    if (at.kind === 'person' && at.user !== rings[i].user) return no('a person\'s call rang someone else\'s phone');
    at.rings.push(rings[i]);
  }
  var answers = 0, last = call.steps[call.steps.length - 1];
  call.steps.forEach(function (s) {
    s.rings = rcMergeRings_(s.rings);
    s.rings.forEach(function (r) { if (r.answered) answers++; });
  });
  if (answers > 1) return no('more than one person answered');
  if (answers && !last.rings.some(function (r) { return r.answered; })) return no('the call moved on after a person answered');
  if (!answers && last && last.kind !== 'menu' && last.result !== 'Missed' && last.result !== 'Abandoned') {
    return no('accepted by a queue or person, but no phone answered');
  }
  if (!last && c.result !== 'Missed' && c.result !== 'Abandoned') return no('accepted, but by nothing on the call');
  return { out: 'call', call: call };
}

/**
 * PURE. A neutral call -> { rows, noTimes }. opts:
 *   wallMs(utcMs)            -> Pacific WALL ms (rcFormatWall_'s input)
 *   extOf(name)              -> the roster's extension for a person ('' = RingCentral's own)
 *   timesOf(call, ring|null) -> { ringSec, talkSec, holdSec } or null when unknown
 */
function rcCallRows_(call, opts) {
  var C = RC_OUT_COL, rows = [], noTimes = false, legNo = 0;
  var at = function (ms) { return rcFormatWall_(opts.wallMs(ms)); };
  var extOf = function (p) { return rcStr_(opts.extOf ? opts.extOf(p.name) : '') || p.ext; };
  var put = function (o) {
    var r = new Array(RC_OUT_WIDTH).fill('');
    r[C.CALL_ID] = o.callId || call.id;
    r[C.LEG_ID] = String(o.leg);
    r[C.START] = at(o.startMs);
    r[C.CONNECTED] = o.answered ? at(o.startMs + (o.ringSec || 0) * 1000) : 'N/A';
    r[C.STOP] = at(o.startMs + o.sec * 1000);
    r[C.DIRECTION] = o.direction;
    r[C.TALK] = rcSecToHms_(o.talkSec || 0);
    r[C.CALL_TIME] = rcSecToHms_(o.sec);
    r[C.CALLER] = o.caller; r[C.CALLER_NAME] = o.callerName || 'N/A';
    r[C.CALLEE] = o.callee || 'N/A'; r[C.CALLEE_NAME] = o.calleeName || 'N/A';
    r[C.CONTEXT] = 'N/A';                          // CDR Output counts an outgoing call only on "N/A"
    r[C.PARENT_CALL_ID] = o.parent || 'N/A';
    r[C.TRANSFER_TO] = 'N/A';
    r[C.DIAL_IN] = o.direction === 'Incoming' && call.dialed ? call.dialed : 'N/A';
    r[C.CALLER_ID] = o.callerId || 'N/A';
    r[C.MISSED] = o.missed ? 'Missed' : '-';
    r[C.ABANDONED] = o.abandoned ? 'Abandoned' : '-';
    r[C.ANSWERED] = o.answered ? 'Answered' : '-';
    r[C.CAUSE] = o.cause || '';
    r[C.CALLEE_HOLD_DURATION] = rcSecToHms_(o.holdSec || 0);
    [C.CALLEE_DISC_ON_HOLD, C.CALLER_DISC_ON_HOLD, C.SIP_CALL_ID, C.DEPARTMENTS, C.PATH].forEach(function (k) { r[k] = 'N/A'; });
    rows.push(r);
  };
  // Ring / talk / hold of an answered phone. Unknown: all of it is talk, and the call says so.
  var split = function (ring, sec) {
    var t = opts.timesOf ? opts.timesOf(call, ring) : null;
    if (t) return { ringSec: t.ringSec || 0, talkSec: t.talkSec || 0, holdSec: t.holdSec || 0 };
    noTimes = true;
    return { ringSec: 0, talkSec: sec, holdSec: 0 };
  };

  if (call.kind === 'outbound') {
    var o = call.answered ? split(null, call.sec) : { ringSec: 0, talkSec: 0, holdSec: 0 };
    put({ leg: 1, startMs: call.startMs, sec: call.sec, direction: 'Outgoing', caller: extOf(call.person), callerName: call.person.name,
      callee: /^\d+$/.test(call.outside) ? '+' + call.outside : call.outside, calleeName: call.outsideName,
      answered: call.answered, ringSec: o.ringSec, talkSec: o.talkSec, holdSec: o.holdSec });
    return { rows: rows, noTimes: noTimes };
  }

  var outside = call.outside || 'Anonymous';
  var main = function (x) { x.direction = 'Incoming'; x.caller = outside; x.callerName = call.outsideName; put(x); };
  if (!call.steps.length) {                        // hung up before any menu, queue or phone
    main({ leg: 1, startMs: call.startMs, sec: call.sec, calleeName: 'Main line', missed: true, abandoned: true });
    return { rows: rows, noTimes: false };
  }
  // Menus before the first queue share legs 1 and 2, so that queue is always leg 3.
  var steps = [], endMs = call.startMs + call.sec * 1000;
  call.steps.forEach(function (s, n) {
    var next = call.steps[n + 1];
    var x = { s: s, last: !next, startMs: s.startMs, sec: s.sec };
    var early = s.kind === 'menu' && !steps.some(function (y) { return y.s.kind !== 'menu'; });
    if (early && steps.length === 2) {
      steps[1].last = !next;
      steps[1].sec = Math.max(steps[1].sec, Math.round((s.startMs - steps[1].startMs) / 1000) + s.sec);
      return;
    }
    steps.push(x);
  });
  steps.forEach(function (x, n) {
    var s = x.s;
    legNo = s.kind === 'queue' && legNo < 3 ? 3 : legNo + 1;
    if (s.kind === 'menu') {
      main({ leg: legNo, startMs: x.startMs, sec: x.sec, callee: s.ext, calleeName: s.name, missed: x.last, abandoned: x.last });
      return;
    }
    var win = s.rings.filter(function (r) { return r.answered; })[0];
    var t = win ? split(win, win.sec) : null;
    var pickMs = win ? win.startMs + t.ringSec * 1000 : 0;
    if (s.kind === 'queue') {
      // The queue leg carries the QUEUE WAIT. 8x8 closes a leg that hands the
      // call on with Cause "Transfer" (A11: seen for an answer, inferred for an overflow).
      main({ leg: legNo, startMs: x.startMs, sec: win ? Math.max(0, Math.round((pickMs - x.startMs) / 1000)) : x.sec,
        callee: s.ext, calleeName: s.name, missed: x.last && !win, abandoned: x.last && !win, cause: win || !x.last ? 'Transfer' : '' });
      s.rings.forEach(function (r) {
        put({ callId: call.id + '-r' + (rows.length + 1), leg: 1, parent: call.id, direction: 'Internal',
          startMs: r.startMs, sec: r.answered ? t.ringSec : r.sec, caller: 'CallQueue (' + s.ext + ')', callerName: call.outsideName,
          callee: extOf(r), calleeName: r.name, callerId: s.name + ',' + s.ext, missed: !r.answered, answered: r.answered });
      });
      if (!win) return;
      legNo++;
    }
    var who = win || { name: s.name, ext: s.ext };
    if (win) {
      main({ leg: legNo, startMs: s.kind === 'queue' ? pickMs : win.startMs, ringSec: s.kind === 'queue' ? 0 : t.ringSec,
        sec: Math.max(0, Math.round((Math.min(endMs, win.startMs + win.sec * 1000) - (s.kind === 'queue' ? pickMs : win.startMs)) / 1000)),
        callee: extOf(who), calleeName: who.name, answered: true, talkSec: t.talkSec, holdSec: t.holdSec });
    } else {
      main({ leg: legNo, startMs: x.startMs, sec: x.sec, callee: extOf(who), calleeName: who.name, missed: true, abandoned: x.last });
    }
  });
  return { rows: rows, noTimes: noTimes };
}

/**
 * PURE. A day's records -> { header, rows, read, converted, sister, fax, rejected,
 * repeats, refused: {why: n}, menusFromQueues: {name: n}, noTimes, queues, people }.
 * Every record read is in exactly one count.
 */
function rcConvertDay_(records, extById, opts) {
  var d = { header: RC_OUT_LABELS.slice(), rows: [], read: (records || []).length, converted: 0, sister: 0, fax: 0, rejected: 0, repeats: 0,
    refused: {}, menusFromQueues: {}, noTimes: 0, queues: {}, people: {} };
  var bump = function (m, k) { m[k] = (m[k] || 0) + 1; };
  var seen = {}, sessions = {}, list = [];
  (records || []).forEach(function (c) {
    if (c.id != null && seen[c.id]) { d.repeats++; return; }         // a page boundary moved while reading
    if (c.id != null) seen[c.id] = true;
    var s = rcStr_(c.telephonySessionId);
    if (s) bump(sessions, s);
    list.push(c);
  });
  list.forEach(function (c) {
    var got = rcReadCall_(c, extById, opts);
    if (got.out === 'call' && sessions[rcStr_(c.telephonySessionId)] > 1) got = { out: 'refused', why: 'several records for one call' };
    if (got.out === 'refused') { bump(d.refused, got.why); return; }
    if (got.out !== 'call') { d[got.out]++; return; }
    var made = rcCallRows_(got.call, opts);
    d.converted++;
    if (made.noTimes) d.noTimes++;
    made.rows.forEach(function (r) { d.rows.push(r); });
    got.call.steps.forEach(function (s, n) {
      if (s.routing) bump(d.menusFromQueues, s.name);
      if (s.kind !== 'queue') return;
      var q = d.queues[s.name] = d.queues[s.name] || { offered: 0, answered: 0, hungUp: 0, hungUpOver60: 0, passedOn: 0 };
      q.offered++;
      if (s.rings.some(function (r) { return r.answered; })) q.answered++;
      else if (n < got.call.steps.length - 1) q.passedOn++;
      else { q.hungUp++; if (s.sec > 60) q.hungUpOver60++; }
      s.rings.forEach(function (r) {
        var p = d.people[r.name] = d.people[r.name] || { rung: 0, answered: 0, missed: 0 };
        p.rung++; p[r.answered ? 'answered' : 'missed']++;
      });
    });
  });
  return d;
}

/** UTC ms -> Pacific wall ms. The zone is asked once per hour of data, not once per row. */
function rcPacificWall_() {
  var memo = {};
  return function (ms) {
    var h = Math.floor(ms / 3600000);
    if (memo[h] == null) memo[h] = rcParseWallMs_(Utilities.formatDate(new Date(h * 3600000), 'America/Los_Angeles', 'yyyy-MM-dd HH:mm:ss')) - h * 3600000;
    return ms + memo[h];
  };
}

/** PURE. The day's report. Queue and staff names and counts only. */
function rcDayText_(d) {
  var L = [], names = function (m) { return Object.keys(m).sort(function (a, b) { return m[b] - m[a] || (a < b ? -1 : 1); }); };
  var refused = names(d.refused).reduce(function (n, k) { return n + d.refused[k]; }, 0);
  L.push('Calls read: ' + d.read + '. Converted: ' + d.converted + ' (' + d.rows.length + ' rows).');
  L.push('Left out on purpose: ' + d.sister + ' sister-company (UDC), ' + d.fax + ' fax, ' + d.rejected + ' rejected by RingCentral'
    + (d.repeats ? ', ' + d.repeats + ' read twice' : '') + '.');
  L.push('NOT converted yet: ' + refused + (refused ? '' : ' -- every call was understood') + '.');
  names(d.refused).forEach(function (k) { L.push('  ' + d.refused[k] + '  ' + k); });
  if (d.noTimes) L.push('Answered calls whose talk time still includes the ringing: ' + d.noTimes + '. The call log does not separate the two; the Call Records export does.');
  var menus = names(d.menusFromQueues);
  if (menus.length) L.push('RingCentral queues read as phone menus (is any of these a real department queue?): '
    + menus.map(function (k) { return rcSafeText_(k, 60) + ' ' + d.menusFromQueues[k]; }).join('; '));
  L.push('', 'QUEUES (whole day, not only working hours): offered / answered / hung up (over 60 s) / passed on');
  Object.keys(d.queues).sort().forEach(function (k) {
    var q = d.queues[k];
    L.push('  ' + rcSafeText_(k, 60) + ': ' + q.offered + ' / ' + q.answered + ' / ' + q.hungUp + ' (' + q.hungUpOver60 + ') / ' + q.passedOn);
  });
  if (!Object.keys(d.queues).length) L.push('  none');
  L.push('', 'PEOPLE RUNG BY A QUEUE: rung / answered / missed');
  Object.keys(d.people).sort().forEach(function (k) {
    var p = d.people[k];
    L.push('  ' + rcSafeText_(k, 60) + ': ' + p.rung + ' / ' + p.answered + ' / ' + p.missed);
  });
  if (!Object.keys(d.people).length) L.push('  none');
  return L.join('\n');
}

/**
 * PURE. How a day's rows are WRITTEN, by the part each row plays. Run on a real
 * 8x8 day and on converted rows alike: a difference is a convention the
 * converter has wrong. Counts of fixed words only -- no name, number or call id.
 */
function rcLegHabits_(rows, isQueue) {
  var C = RC_OUT_COL, trees = {}, roles = {};
  var blank = function (v) { var s = rcStr_(v); return !s || s === '-' || /^n\/?a$/i.test(s); };
  var bump = function (role, field, val) {
    var f = roles[role] = roles[role] || { n: 0, f: {} };
    if (!field) { f.n++; return; }
    var m = f.f[field] = f.f[field] || {};
    m[val] = (m[val] || 0) + 1;
  };
  var context = function (v) {
    var s = rcStr_(v);
    return !s ? '(blank)' : /^n\/?a$/i.test(s) ? 'N/A' : /CallQueue/i.test(s) ? 'CallQueue' : /CallForking/i.test(s) ? 'CallForking' : /^\d+$/.test(s) ? 'a number' : 'other text';
  };
  var note = function (role, r) {
    bump(role);
    var leg = parseInt(r[C.LEG_ID], 10);
    bump(role, 'Leg', leg >= 7 ? '7+' : String(leg || '?'));
    bump(role, 'Direction', rcSafeText_(r[C.DIRECTION]) || '(blank)');
    bump(role, 'Flags', [C.MISSED, C.ABANDONED, C.ANSWERED].filter(function (k) { return !blank(r[k]); }).map(function (k) { return rcSafeText_(r[k]); }).join('+') || 'none');
    bump(role, 'Cause', blank(r[C.CAUSE]) ? '(blank)' : rcSafeText_(r[C.CAUSE]));
    bump(role, 'Context', context(r[C.CONTEXT]));
    bump(role, 'Talk', /[1-9]/.test(rcStr_(r[C.TALK])) ? 'some' : 'zero');
    bump(role, 'Departments', blank(r[C.DEPARTMENTS]) ? 'none' : 'filled');
  };
  (rows || []).forEach(function (r) {
    if (!r || blank(r[C.CALL_ID])) return;
    if (!blank(r[C.PARENT_CALL_ID])) { if (/^CallQueue/i.test(rcStr_(r[C.CALLER]))) note('A person rung by a queue', r); return; }
    (trees[rcStr_(r[C.CALL_ID])] = trees[rcStr_(r[C.CALL_ID])] || []).push(r);
  });
  Object.keys(trees).forEach(function (id) {
    var t = trees[id].slice().sort(function (a, b) { return (Number(a[C.LEG_ID]) || 0) - (Number(b[C.LEG_ID]) || 0); });
    if (!t.some(function (r) { return rcStr_(r[C.DIRECTION]) === 'Incoming'; })) {
      if (rcStr_(t[0][C.DIRECTION]) === 'Outgoing') note('An outgoing call', t[0]);
      return;
    }
    t.forEach(function (r, i) {
      if (rcStr_(r[C.DIRECTION]) !== 'Incoming') return;
      var next = t.slice(i + 1).filter(function (x) { return rcStr_(x[C.DIRECTION]) === 'Incoming'; })[0];
      if (isQueue(rcStr_(r[C.CALLEE_NAME]))) {
        note(!blank(r[C.ABANDONED]) ? 'A queue the caller hung up in' : next && !blank(next[C.ANSWERED]) && !isQueue(rcStr_(next[C.CALLEE_NAME])) ? 'A queue that was answered'
          : next && isQueue(rcStr_(next[C.CALLEE_NAME])) ? 'A queue that passed the call to another queue' : 'A queue, any other ending', r);
      } else if (!blank(r[C.ANSWERED]) && /[1-9]/.test(rcStr_(r[C.TALK]))) note('A person who answered', r);
      else note('Any other incoming leg (menus, unanswered people)', r);
    });
  });
  return roles;
}

function rcLegHabitsText_(roles) {
  return Object.keys(roles).sort().map(function (k) {
    var f = roles[k].f;
    return k + ' -- ' + roles[k].n + ' row(s)\n' + Object.keys(f).map(function (x) {
      var v = Object.keys(f[x]).sort(function (a, b) { return f[x][b] - f[x][a]; });
      return '    ' + x + ': ' + v.slice(0, 6).map(function (y) { return y + ' ' + f[x][y]; }).join(', ') + (v.length > 6 ? ', ...' : '');
    }).join('\n');
  }).join('\n') || 'no calls';
}

/** A YYYY-MM-DD answer, the default on a blank one, or '' on Cancel / a bad date (said). */
function rcAskDay_(title, dateIso, question, fallback) {
  var iso = rcStr_(dateIso);
  if (!iso) {
    try {
      var ui = SpreadsheetApp.getUi();
      var ans = ui.prompt(title, question, ui.ButtonSet.OK_CANCEL);
      if (ans.getSelectedButton() !== ui.Button.OK) return '';
      iso = rcStr_(ans.getResponseText());
    } catch (uiErr) { iso = ''; }
  }
  if (!iso) iso = fallback;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  hpSay_(title, 'Enter a date as YYYY-MM-DD.');
  return '';
}

/** CDR Tools -> RingCentral -> "Try the converter on a day (read-only)…". Reads the call log; writes nothing. */
function previewRingCentralDay(dateIso) {
  var title = 'RingCentral converter (trial)';
  var got = rcApiCreds_();
  if (got.missing.length) { hpSay_(title, 'Not set in this project\'s Script Properties: ' + got.missing.join(', ') + '.'); return null; }
  var iso = rcAskDay_(title, dateIso, 'Which day (YYYY-MM-DD)? Blank = yesterday.', rcWallIso_(rcNowWallMs_() - 86400000));
  if (!iso) return null;
  var s = rcApiSignIn_(title, got.creds), ex, cl;
  if (!s) return null;
  try {
    ex = rcApiPages_(s, '/restapi/v1.0/account/~/extension?perPage=1000', 10);
    var day = rcApiDayRange_(iso);
    if (ex.ok) cl = rcApiPages_(s, '/restapi/v1.0/account/~/call-log?view=Detailed&type=Voice&perPage=' + RC_API_LOG_PER_PAGE_
      + '&dateFrom=' + encodeURIComponent(day.from) + '&dateTo=' + encodeURIComponent(day.to), RC_API_LOG_MAX_PAGES_);
  } finally { s.signOut(); }
  if (!ex.ok) { hpSay_(title, 'The extension list is not readable -- ' + ex.error); return null; }
  if (!cl.ok && !cl.records.length) { hpSay_(title, 'The call log is not readable -- ' + cl.error); return null; }
  var extById = {}, look = rcLiveLookups_();
  ex.records.forEach(function (x) { extById[String(x.id)] = x; });
  var d = rcConvertDay_(cl.records, extById, {
    isQueue: look.isQueue, wallMs: rcPacificWall_(),
    extOf: function (n) { return (look.roster.extsOfName[look.canonical(n)] || [])[0] || ''; }
  });
  hpSay_(title, iso + ' (Central). Nothing was written.'
    + (cl.ok && cl.complete ? '' : ' ONLY PART OF THE DAY was read' + (cl.error ? ' (' + cl.error + ')' : '') + '.')
    + '\n' + rcDayText_(d) + '\n\nHOW THE ROWS ARE WRITTEN\n' + rcLegHabitsText_(rcLegHabits_(d.rows, look.isQueue)));
  return d;
}

/** CDR Tools -> RingCentral -> "How 8x8 writes a day (read-only)…". Reads one Call_Legs tab; writes nothing. */
function describe8x8Day(dateIso) {
  var title = 'How 8x8 writes a day';
  var iso = rcAskDay_(title, dateIso, 'Which 8x8 day (YYYY-MM-DD)? Its Call_Legs tab must still be here. Blank = yesterday.', rcWallIso_(rcNowWallMs_() - 86400000));
  if (!iso) return null;
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Call_Legs_' + iso);
  if (!sh) { hpSay_(title, 'There is no Call_Legs_' + iso + ' tab in this workbook.'); return null; }
  var rows = sh.getDataRange().getDisplayValues().slice(1), look = rcLiveLookups_();
  var roles = rcLegHabits_(rows, look.isQueue);
  hpSay_(title, 'Call_Legs_' + iso + ', ' + rows.length + ' rows. Nothing was written.\n' + rcLegHabitsText_(roles));
  return roles;
}
