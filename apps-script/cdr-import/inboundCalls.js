// ============================================================================
// inboundCalls.js — per-call inbound capture (cdr-import project)
// ----------------------------------------------------------------------------
// Produces ONE record per distinct inbound call (grouped across all legs by
// root Call ID, stitching CallForking satellites via Parent Call ID), then
// mirrors them to Neon's `inbound_calls` table. Complements the per-AGENT
// outbound phone capture in neonWrite.js (call_history_phones); this is the
// CALL-level inbound view.
//
// Validated against real Raw Data scenarios:
//   - answered (single queue + multi-queue bounce / transfer)
//   - abandoned in IVR (never reached a queue)
//   - abandoned in queue (incl. re-ring same agent N times)
//   - answered-then-abandoned-on-hold (caller hung up while held)
//
// Captures: caller_hash (deterministic HMAC, matches insurance_numbers +
// call_history_phones; null for Anonymous), dial_in_number (DID / marketing
// line), disposition (answered|abandoned|missed) + abandon_stage
// (ivr|queue|direct -- R5: 'direct' = abandoned while ringing a PERSON's
// line, split out of 'ivr'), first_agent (first person the call rang),
// abandoned_on_hold + hold_seconds, wait_seconds (time-to-answer / -abandon),
// the queue journey (entry/final queue, num_queues, num_transfers), the call
// start time (call_start, 'HH:MM:SS' in the CDR's native timezone), and the
// full leg-by-leg JOURNEY (ordered events: IVR/queue/agent legs with
// timestamps, durations, talk/hold seconds, and missed/abandoned flags) --
// the raw legs are pruned at 14 days (DeleteOldSheets), so the journey
// column is the only durable record of the per-call path. Consumed by the
// dashboard's Caller Lookup (CallerLookup.gs).
//
// buildInboundCallRecords_(rawRows) is PURE (no Apps Script globals) so it's
// unit-tested directly. The Neon write reuses getReachableNeonConn_ +
// cdrHashPhone_ from neonWrite.js (same project, flat global scope).
// ============================================================================

// Raw Data column indices (0-based) — same layout the CDR export uses.
var IC_COL = {
  CALL_ID: 0, LEG_ID: 1, START: 2, CONNECTED: 3, STOP: 4, DIRECTION: 5,
  TALK: 6, CALL_TIME: 7, CALLER: 8, CALLER_NAME: 9, CALLEE: 10, CALLEE_NAME: 11,
  PARENT_CALL_ID: 14, TRANSFER_TO: 15, DIAL_IN: 16, MISSED: 23, ABANDONED: 24, ANSWERED: 25,
  CAUSE: 26, CALLEE_HOLD_DURATION: 32, CALLEE_DISC_ON_HOLD: 33, CALLER_DISC_ON_HOLD: 34,
  SIP_CALL_ID: 35, DEPARTMENTS: 36
};

// ---- pure helpers -----------------------------------------------------------

function icDigits_(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

// An external phone (>= 10 digits) normalized to "+<digits>" so it matches the
// outbound capture + insurance_numbers hashing. Internal exts ("183"),
// "CallQueue (103)", "Anonymous", blanks -> null.
function icExternalNumber_(s) {
  var d = icDigits_(s);
  return d.length >= 10 ? '+' + d : null;
}

function icIsAnonymous_(s) {
  var t = String(s == null ? '' : s).trim();
  return t === '' || /anon|restrict|private|unknown|withheld/i.test(t);
}

function icIsTrue_(s) { return String(s == null ? '' : s).trim().toUpperCase() === 'TRUE'; }

// The employee who PLACED an internal-origin call, from the leg's CALLER
// columns. Mirrors firstAgent's guards: blank/N-A, queue names and
// phone-shaped values are all rejected (a raw number must never be stored).
function icOriginAgentName_(leg) {
  // PC-7 (broad-scan 2026-10-01): an EXTERNAL caller is a customer, not an
  // employee -- its CALLER_NAME is the customer's CNAM (PHI). The name-shape
  // guards below only catch a PHONE-shaped name, so an outbound call whose
  // customer was transferred into a queue (no Incoming leg -> captured as
  // internal-origin) could store "SMITH JOHN" in origin_agent, which the
  // receiving dept's managers see. icAnswerLegAgent_ and first_agent already
  // refuse external parties; this is the same rule at the source.
  if (leg && icExternalNumber_(leg[IC_COL.CALLER])) return null;
  var n = String((leg && leg[IC_COL.CALLER_NAME]) == null ? '' : leg[IC_COL.CALLER_NAME]).trim();
  if (!n || n.toUpperCase() === 'N/A') return null;
  if (icIsQueueName_(n)) return null;
  if (/^\+?[\d\s\-().]{7,}$/.test(n)) return null;
  return n.slice(0, IC_JOURNEY_NAME_MAX);
}

// S2C-1 (owner's leg-shape probe, 2026-09-28): WHO is the agent on an
// answered talk leg of a captured inbound call? Normally the CALLEE (an
// Incoming leg ringing the agent's extension -- 561 of 583 answered calls on
// 2026-09-24). But 22 of them (3.8%) carried the agent ONLY on their own
// Outgoing talk leg, whose CALLEE is the CUSTOMER's number and whose CALLER is
// the agent's extension (20 of 22). Keying on CALLEE indexed those legs under
// the customer's phone digits -- the agent was invisible to the transfer
// matchers -- and its CALLEE_NAME is the customer's CNAM (PHI), so the name
// must come from CALLER_NAME here. Returns {ext, name, viaCallee} or null.
function icAnswerLegAgent_(leg) {
  if (icExternalNumber_(leg[IC_COL.CALLEE])) {
    if (icExternalNumber_(leg[IC_COL.CALLER])) return null;   // external both ends: no agent
    var cext = icDigits_(leg[IC_COL.CALLER]);
    return cext ? { ext: cext, name: icOriginAgentName_(leg) || '', viaCallee: false } : null;
  }
  var aext = icDigits_(leg[IC_COL.CALLEE]);
  return aext ? { ext: aext, name: String(leg[IC_COL.CALLEE_NAME] == null ? '' : leg[IC_COL.CALLEE_NAME]).trim(),
                  viaCallee: true } : null;
}

// The matchers' uniqueness is per CALL, not per leg: one call can carry the
// agent twice (a ring leg AND their own talk leg -- the very reason S2C-1 was
// held back), and two entries for the SAME root are not an ambiguity. Returns
// the distinct roots, first-seen order.
function icDistinctRoots_(matches) {
  var seen = {}, out = [];
  (matches || []).forEach(function (m) { if (!seen[m.root]) { seen[m.root] = true; out.push(m.root); } });
  return out;
}

// Of several entries for ONE root, the one to describe the answer with: a
// CALLEE-identified leg names the agent the way every other record does.
function icPickAgentEntry_(matches) {
  return matches.filter(function (m) { return m.viaCallee; })[0] || matches[0];
}

// The raw CDR org-chart label on that same leg ("Field Operations (Market
// Activity)"). Context only -- it is NOT a dashboard dept header (the
// final_dept name-space caveat), so no attribution ever keys on it.
function icOriginDeptLabel_(leg) {
  var d = String((leg && leg[IC_COL.DEPARTMENTS]) == null ? '' : leg[IC_COL.DEPARTMENTS]).trim();
  if (!d || d.toUpperCase() === 'N/A') return null;
  return d.slice(0, IC_JOURNEY_NAME_MAX);
}

// Does this leg belong to the ORIGINATOR of an internal-origin call?
//
// Why this exists: a CDR "root" is a leg TREE, not a call. A warm transfer
// puts two people's legs under one root -- the owner's 2026-08-21 sample has
// Margie's leg into A_Q_FieldOps and Marie's Outgoing leg to the customer
// under root 1783983008517. `answered` for an internal-origin record used to
// be "any talk leg in the tree said Answered", so a SIBLING agent's external
// customer leg could mark a genuinely-abandoned internal assist as answered --
// silently shrinking the one population the path drill serves (measured
// 2026-08-24: 6 of 28 outbound-linked assists sat on a shared tree, and 170 of
// 185 internal records read `answered`).
//
// Two arms, because the delivery leg does not always carry the originator's
// extension in CALLER: the ext arm matches the plain agent-to-agent shape
// (`caller 363 -> callee 279`), the NAME arm rescues the queue-fronted shape
// (`caller "CallQueue (144)"` with CALLER_NAME still the originator). Either
// suffices; an external Outgoing leg is excluded outright, since the party
// answering an internal queue call is always an internal extension.
function icLegFromOriginator_(leg, originExt, originName) {
  if (!leg) return false;
  if (String(leg[IC_COL.DIRECTION] == null ? '' : leg[IC_COL.DIRECTION]).trim() === 'Outgoing'
      && icExternalNumber_(leg[IC_COL.CALLEE])) return false;
  if (originExt && icDigits_(leg[IC_COL.CALLER]) === originExt) return true;
  if (originName) {
    var cn = String(leg[IC_COL.CALLER_NAME] == null ? '' : leg[IC_COL.CALLER_NAME]).trim();
    if (cn && cn === originName) return true;
  }
  return false;
}

// IMP-1: must match every live queue identity, not just the A_Q_* family.
// "Backup CSR" is a first-class queue in this install (the DQE pipeline's
// queue regex is (A_Q_\w+|Backup CSR) -- buildDQEHistoricalData.js). With
// the old /^A_Q_/-only test, a call whose (only) queue leg was Backup CSR
// was captured with abandon_stage='ivr' and entry_queue=NULL -- it vanished
// from CSR's per-dept Inbound report/heatmap, and (Call_Legs prune at ~14
// days) the mis-capture was permanent.
//
// F1: that fix was a HARDCODED literal, so the next non-A_Q_ queue would
// recur the same silent, permanent mis-capture -- and neither diagnostic can
// see it: `scanInboundQueueNames_` (the Dept Config "Discovered inbound
// queues" panel) and the QCD-parity check's unattributed-queue list BOTH
// filter `COALESCE(entry_queue,'') <> ''`, so a queue that was never
// recognized has no row to discover. Recognition is now ALSO fed from the
// admin-authored `Dept Config` sheet (QCD Queues + Inbound Queue Aliases),
// loaded once per run by icLoadConfiguredQueueNames_. Strictly ADDITIVE: the
// regex below still matches on its own, so this can only ever recognize MORE
// names than before, never fewer.
//
// IC_KNOWN_QUEUE_NAMES_ is a module global (not a parameter) so
// buildInboundCallRecords_ stays PURE for the unit harness -- null means
// pattern-only, which is exactly the pre-F1 behavior the existing tests pin.
var IC_KNOWN_QUEUE_NAMES_ = null;    // { lowercased queue name: true } | null

// F1b (measured, not hypothetical): the `^A_Q_` anchor missed every
// BRAND-PREFIXED queue. `UDC_A_Q_Main` (Universal Dialysis Center) and
// `UUC_A_Q_Main` (Universal Urgent Care) are both first-class queues -- the DQE
// pipeline has listed them in DQE_EXCLUDED_AGENTS for some time, and IMP-8's
// comment discusses UDC_A_Q_Main by name -- but the anchor meant inbound
// capture never recognized them: entry_queue=NULL, attributable to no dept,
// invisible in every dept's Inbound report AND in the entry_queue-based
// discovery panel. A journey-leg histogram over abandoned NULL-entry_queue
// calls found UDC_A_Q_Main on 38 abandons in one ~8-week window, still
// accruing. Config alone could not have fixed this: an admin can only add an
// alias for a queue they know is missing, and nothing surfaced it.
//
// So the A_Q_ arm now matches at start OR after an underscore -- `UDC_A_Q_`,
// `UUC_A_Q_`, and any future brand prefix. The 'Backup CSR' arm stays EXACT
// (deliberately NOT the DQE pipeline's boundary pattern, which would make
// "Jane Backup CSR" a queue -- pinned false by the IMP-1 tests).
function icIsQueueName_(name) {
  var t = String(name == null ? '' : name).trim();
  if (/(?:^|_)A_Q_/i.test(t) || /^backup csr$/i.test(t)) return true;
  return !!(t && IC_KNOWN_QUEUE_NAMES_ && IC_KNOWN_QUEUE_NAMES_[t.toLowerCase()]);
}

// "H:MM:SS" -> seconds (0 on blank/N/A).
function icTimeToSec_(s) {
  var str = String(s == null ? '' : s).trim();
  var p = str.split(':');
  if (p.length !== 3) return 0;
  return (parseInt(p[0], 10) || 0) * 3600 + (parseInt(p[1], 10) || 0) * 60 + (parseInt(p[2], 10) || 0);
}

// "MM/DD/YYYY HH:MM:SS" -> epoch ms (NaN on unparseable).
// IMP-10: the CDR's PST wall-clock string is parsed as a UTC instant
// (Date.UTC) rather than a script-TZ-local Date. These ms values are only
// ever DIFFERENCED, ORDERED, or re-FORMATTED (icIsoDate_/icIsoTime_ read
// UTC getters), so treating the wall clock as UTC makes all of that pure
// wall-clock math -- immune to the Chicago DST edges where the old
// local-Date parse skewed overnight calls two nights a year (the
// spring-forward hour doesn't exist locally; the fall-back hour is
// ambiguous). Never mix these ms values with real-clock Date.now().
function icParseTs_(s) {
  var str = String(s == null ? '' : s).trim();
  var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(str);
  if (!m) return NaN;
  return Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6]);
}

function icIsoDate_(ms) {
  if (isNaN(ms)) return null;
  var d = new Date(ms);
  var mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  var dd = String(d.getUTCDate()).padStart(2, '0');
  return d.getUTCFullYear() + '-' + mm + '-' + dd;
}

// 'HH:MM:SS' (zero-padded -> lexicographically sortable within a day).
function icIsoTime_(ms) {
  if (isNaN(ms)) return null;
  var d = new Date(ms);
  var p = function (n) { return String(n).padStart(2, '0'); };
  return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}

// Journey size caps. 40 events covers every real call shape we've seen
// (a pathological re-ring loop gets truncated, not dropped); 80 chars
// bounds a runaway callee-name cell.
var IC_JOURNEY_MAX_EVENTS = 40;
var IC_JOURNEY_NAME_MAX = 80;

/**
 * PURE (FO-1). How long one leg RANG, in whole seconds: start to connect when
 * the leg was ANSWERED (talk > 0 on an 'Answered' leg -- the disposition's
 * gate), start to stop otherwise (the caller hung up, or the ring timed out).
 * The same rule as outboundCalls.js's ring_seconds: CONNECTED is not trusted
 * on an unanswered leg. Null when a timestamp does not parse.
 */
function icFirstRingSec_(leg) {
  var startMs = icParseTs_(leg[IC_COL.START]);
  var answered = icTimeToSec_(leg[IC_COL.TALK]) > 0
    && String(leg[IC_COL.ANSWERED] == null ? '' : leg[IC_COL.ANSWERED]).trim() === 'Answered';
  var edgeMs = answered ? icParseTs_(leg[IC_COL.CONNECTED]) : icParseTs_(leg[IC_COL.STOP]);
  return (!isNaN(startMs) && !isNaN(edgeMs))
    ? Math.max(0, Math.round((edgeMs - startMs) / 1000)) : null;
}

/**
 * PURE. Ordered leg-by-leg journey for one call (legs pre-sorted by
 * start). Each event: { t: 'HH:MM:SS', name, kind: queue|answer|leg,
 * secs?, talk?, hold?, missed?, abandoned? }. 'leg' covers both IVR
 * legs and missed agent rings -- the CDR doesn't distinguish them
 * reliably, and the name makes it obvious to a human reader.
 *
 * PHI guard: a callee NAME that looks like a phone number (external
 * forward) is masked -- `inbound_calls` carries hashes only, never raw
 * numbers. Caller-side fields (number, CNAM name) are never included.
 *
 * NX-1 (owner 2026-10-29): a leg whose CALLEE is an outside number used to
 * print "N." when its name cell was N/A -- the IMP-12 initials mask ran
 * before the N/A check and made "N/A" an initial. Now: when that number is
 * the CALLER's own (`opts.callerNumber`, the inbound capture passes it) the
 * step reads "(caller)" -- the agent's leg to the caller, which 8x8 keeps
 * beside the agent's answer leg and across a warm transfer (NX-0 sizes it);
 * any other outside number keeps the masked CNAM, or "(external number)"
 * when there is none (the marker the outbound readers look for first).
 *
 * HOH-1 (owner 2026-10-29): with `opts.markHoldHangup` (the inbound capture),
 * the step whose Incoming leg carries Caller Disconnect On Hold is stamped
 * `holdHangup: true`, so the path can show WHERE the caller hung up while
 * held. HOH-0b measured it on the call's last leg in 149 of 149 flags.
 */
function icBuildJourney_(legs, opts) {
  var callerNo = (opts && opts.callerNumber) || null;
  var events = [];
  for (var i = 0; i < legs.length && events.length < IC_JOURNEY_MAX_EVENTS; i++) {
    var l = legs[i];
    // IXT-1 (owner 2026-10-27): a call-recording leg is not a step of the
    // call -- it printed as "(unknown)" with the recording's length.
    if (icIsRecordingLeg_(l)) continue;
    var rawName = String(l[IC_COL.CALLEE_NAME] == null ? '' : l[IC_COL.CALLEE_NAME]).trim();
    var isQueue = icIsQueueName_(rawName);
    var name = rawName;
    var calleeExt = !isQueue ? icExternalNumber_(l[IC_COL.CALLEE]) : null;
    if (/^\+?[\d\s\-().]{7,}$/.test(name)) name = '(external number)';
    else if (calleeExt && callerNo && calleeExt === callerNo) name = '(caller)';
    else if (calleeExt && (!name || name.toUpperCase() === 'N/A')) name = '(external number)';
    else if (calleeExt) {
      // P-11 (broad-scan 2026-09-17): a leg whose CALLEE is an external number
      // carries the external party's CNAM as its name (a forward / transfer
      // out) -- the IMP-12 initials rule applies to it exactly as it does to
      // the caller-side name the phones mirror stores. Internal callees (an
      // agent, a queue, an IVR node) keep their names.
      name = (typeof cdrMaskExternalName_ === 'function' ? cdrMaskExternalName_(name) : null) || '(external caller)';
    }
    if (!name || name.toUpperCase() === 'N/A') name = '(unknown)';
    var talk = icTimeToSec_(l[IC_COL.TALK]);
    var hold = icTimeToSec_(l[IC_COL.CALLEE_HOLD_DURATION]);
    var answered = talk > 0
      && String(l[IC_COL.ANSWERED] == null ? '' : l[IC_COL.ANSWERED]).trim() === 'Answered';
    var startMs = icParseTs_(l[IC_COL.START]);
    var stopMs  = icParseTs_(l[IC_COL.STOP]);
    var ev = {
      t: icIsoTime_(startMs),
      name: name.slice(0, IC_JOURNEY_NAME_MAX),
      kind: isQueue ? 'queue' : (answered ? 'answer' : 'leg'),
    };
    if (!isNaN(startMs) && !isNaN(stopMs)) ev.secs = Math.max(0, Math.round((stopMs - startMs) / 1000));
    if (talk > 0) ev.talk = talk;
    if (hold > 0) ev.hold = hold;
    if (opts && opts.markHoldHangup && icIsTrue_(l[IC_COL.CALLER_DISC_ON_HOLD])
        && String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim() === 'Incoming') ev.holdHangup = true;
    if (String(l[IC_COL.ABANDONED] == null ? '' : l[IC_COL.ABANDONED]).trim() === 'Abandoned') {
      ev.abandoned = true;
    } else if (!answered
        && String(l[IC_COL.MISSED] == null ? '' : l[IC_COL.MISSED]).trim() === 'Missed') {
      ev.missed = true;
    }
    events.push(ev);
  }
  return icQueueFirstWithinSecond_(events);
}

/**
 * PURE (QF-1, owner 2026-10-28). A queue and the first agent it rings often
 * start in the SAME second, and 8x8 can give the ring the lower leg id, so the
 * time-then-leg-id sort put the ring BEFORE its queue ("Adrian ✗ -> Sales").
 * Within a run of events sharing one `t`, queue events move ahead of the rest;
 * every other order is kept (a stable partition, so rings keep their leg-id
 * order and two same-second queues keep theirs). The dashboard's display
 * shapers apply the same rule to journeys stored before this
 * (CallerLookup.gs::clQueueFirstWithinSecond_). Mutates nothing; returns a new
 * array.
 */
function icQueueFirstWithinSecond_(events) {
  var out = [];
  for (var i = 0; i < (events || []).length; ) {
    var j = i;
    while (j < events.length && events[j] && events[i] && events[j].t === events[i].t) j++;
    if (j === i) j = i + 1;
    var run = events.slice(i, j);
    run.filter(function (e) { return e && e.kind === 'queue'; }).forEach(function (e) { out.push(e); });
    run.filter(function (e) { return !(e && e.kind === 'queue'); }).forEach(function (e) { out.push(e); });
    i = j;
  }
  return out;
}

/** PURE. A call-recording leg ("CallRecording" / "CallRecording (620)"). */
function icIsRecordingLeg_(leg) {
  return /^CallRecording\b/i.test(String(leg && leg[IC_COL.CALLEE] == null ? '' : leg[IC_COL.CALLEE]).trim());
}

/**
 * PURE (NX-2, owner 2026-10-30). A leg that shows a caller CALLING IN:
 * Direction Incoming and NOT 8x8's call-recording leg. 8x8 marks the recording
 * leg Incoming with the far end's number as its caller -- on an OUTBOUND call
 * too (the owner's 10/19 call 1783985220389: Alan's 1-second outbound call plus
 * an "Incoming" CallRecording leg "from" the customer). A bare Incoming test
 * filed such calls as inbound ones answered in a second (the old "N." step)
 * and the outbound capture's Gate 1 dropped them. Every "is this an inbound
 * call's group?" test uses this, never a bare Direction check.
 */
function icIsCallerIncoming_(leg) {
  return String(leg && leg[IC_COL.DIRECTION] == null ? '' : leg[IC_COL.DIRECTION]).trim() === 'Incoming'
    && !icIsRecordingLeg_(leg);
}

/**
 * PURE (CNH-3, cycle 262 Batch 2, scan F4). The moment a call an EMPLOYEE
 * PLACED was handed to a colleague, or null when `legs` (one call group) is
 * not that shape. 8x8 writes the hand-over leg of such a call with the OUTSIDE
 * party as caller, Direction Incoming -- so the group reads as an inbound call
 * although no customer dialed in (the owner's call 1796368772296, DID-5).
 * It is that shape only when ALL hold:
 *   * the group BEGINS with the dial: its earliest leg (8x8's recording legs
 *     aside) is an Outgoing leg to an outside number. A transfer's
 *     continuation, in which the customer is merged in as an Outgoing leg
 *     after the colleagues' Internal consult legs, does not begin that way;
 *   * every caller-Incoming leg starts AFTER a dial to its own caller's
 *     number (last ten digits) -- an anonymous caller, or any number nobody
 *     dialed first, keeps the group an inbound call;
 *   * (icPlacedHandOverRoots_) no other call names this one in Transfer To
 *     Call ID -- that is OBX-1's continuation, never a placed call.
 * The value is the first caller-Incoming leg's start (ms): legs before it are
 * the placer's own dial. The ONE rule the outbound capture and the Direct
 * build share (outbound-handover.test.js drives both on one fixture). The
 * INBOUND capture keeps the call and MARKS it (icMarkPlacedHandOvers_, CNH-7).
 */
function icPlacedHandOverCutoff_(legs) {
  var firstInc = NaN;
  var incs = [];
  (legs || []).forEach(function (l) {
    if (!icIsCallerIncoming_(l)) return;
    incs.push(l);
    var t = icParseTs_(l[IC_COL.START]);
    if (!isNaN(t) && (isNaN(firstInc) || t < firstInc)) firstInc = t;
  });
  if (!incs.length || isNaN(firstInc)) return null;
  var dialed = {}, firstDial = NaN, firstLeg = NaN;
  (legs || []).forEach(function (l) {
    var t = icParseTs_(l[IC_COL.START]);
    if (isNaN(t)) return;
    if (!icIsRecordingLeg_(l) && (isNaN(firstLeg) || t < firstLeg)) firstLeg = t;
    if (String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim() !== 'Outgoing') return;
    var n = icExternalNumber_(l[IC_COL.CALLEE]);
    if (!n || t >= firstInc) return;
    dialed[icDigits_(n).slice(-10)] = true;
    if (isNaN(firstDial) || t < firstDial) firstDial = t;
  });
  if (isNaN(firstDial) || firstDial > firstLeg) return null;   // the group does not begin with the dial
  for (var i = 0; i < incs.length; i++) {
    var cd = icDigits_(incs[i][IC_COL.CALLER]);
    if (cd.length < 10 || !dialed[cd.slice(-10)]) return null;
  }
  return firstInc;
}

/** PURE (CNH-3). { root call id: cutoff ms } for every placed-then-handed-over group in a day's leg rows. */
function icPlacedHandOverRoots_(rawRows) {
  var groups = {}, rootOf = {};
  var clean = function (v) { var x = String(v == null ? '' : v).trim(); return (x && x.toUpperCase() !== 'N/A') ? x : ''; };
  (rawRows || []).forEach(function (r) {
    if (!r) return;
    var own = clean(r[IC_COL.CALL_ID]);
    if (!own) return;
    var root = clean(r[IC_COL.PARENT_CALL_ID]) || own;
    rootOf[own] = root;
    (groups[root] = groups[root] || []).push(r);
  });
  // A call another call names in Transfer To Call ID is that transfer's continuation.
  var continued = {};
  (rawRows || []).forEach(function (r) {
    if (!r) return;
    var own = clean(r[IC_COL.CALL_ID]), to = clean(r[IC_COL.TRANSFER_TO]);
    if (!own || !to) return;
    var toRoot = rootOf[to] || to;
    if (toRoot !== (rootOf[own] || own)) continued[toRoot] = true;
  });
  var out = {};
  Object.keys(groups).forEach(function (root) {
    if (continued[root]) return;
    var c = icPlacedHandOverCutoff_(groups[root]);
    if (c != null) out[root] = c;
  });
  return out;
}

// SQL literal builders for the INLINE inbound insert (mirrors the phone-child
// inline approach: eliminates ~14 JDBC bind-bridge calls per row, the
// dominant per-row Apps Script cost). Free-text fields are single-quote
// escaped; ints/bools/hash are inherently safe. S2C-4 (broad-scan
// 2026-09-23): NUL is stripped too, as neonSqlLit_ / nbSqlLit_ already do --
// Postgres rejects a \u0000 in a text literal, which failed the WHOLE date's
// transaction on every re-import (these tables have no sheet primary).
function icSqlStr_(s) {
  if (s == null || s === '') return 'NULL';
  return "'" + String(s).replace(/\u0000/g, '').replace(/'/g, "''") + "'";
}
function icSqlInt_(n) { var v = parseInt(n, 10); return isFinite(v) ? String(v) : 'NULL'; }
function icSqlHash_(h) { return (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) ? "'" + h + "'" : 'NULL'; }

/**
 * F2. Authoritative per-date DELETE with no insert -- the zero-record arm of
 * the inbound/outbound writers. Used ONLY when the source had rows but produced
 * no records for `dateIso`, so the date's existing rows are provably stale.
 *
 * Shares the writers' contract: never throws (best-effort, like its callers),
 * and reports `unreachable` so a deferred-mirror date stays queued rather than
 * being marked done with the phantoms still in place. A missing table is a
 * clean no-op (nothing to delete yet).
 */
// NR-1: the writer's error, made safe to put in a Pipeline Health note, an
// admin email or a backfill summary. The full text still goes to the execution
// log; this copy is one line, capped, and any standalone 10-11 digit run (the
// shape of a phone number) is masked, so a database error that echoes a value
// can never carry a caller's number out (INV-62). Call ids (13 digits) survive.
function icWriterErrorReason_(e) {
  var msg = (e && e.message) ? e.message : String(e);
  msg = msg.replace(/\s+/g, ' ').trim()
    .replace(/(^|[^\d])1?\d{10}(?!\d)/g, '$1[number]');
  return msg.length > 200 ? msg.slice(0, 197) + '...' : msg;
}

function icDeleteDateOnly_(table, dateIso, label) {
  var conn = null;
  try {
    conn = getReachableNeonConn_();
    if (!conn) {
      Logger.log('%s: zero records for %s and Neon unreachable — stale rows (if any) '
        + 'left in place; retry will clear them.', label, dateIso);
      return { inserted: 0, skipped: 0, unreachable: true };
    }
    // Inline literal via icSqlStr_, matching the authoritative DELETE in the
    // writers above (this file uses createStatement throughout). dateIso is the
    // caller's own expectedDateIso, and icSqlStr_ escapes it regardless.
    var stmt = conn.createStatement();
    stmt.execute('DELETE FROM ' + table + ' WHERE call_date = ' + icSqlStr_(dateIso) + '::date');
    stmt.close();
    Logger.log('%s: zero records for %s (source had rows) — cleared any stale %s row(s).',
      label, dateIso, table);
    return { inserted: 0, skipped: 0, cleared: true };
  } catch (e) {
    var msg = (e && e.message) ? e.message : String(e);
    // An absent table just means the capture has never written -- nothing stale
    // to clear, so this is a success, not a failure the caller should log.
    if (/does not exist|undefined table|relation .* does not exist/i.test(msg)) {
      return { inserted: 0, skipped: 0, cleared: true };
    }
    Logger.log('%s: zero-record cleanup for %s failed (best-effort): %s', label, dateIso, msg);
    return { inserted: 0, skipped: 0, error: true, errorMessage: icWriterErrorReason_(e) };
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

// Per-statement budget for the VALUES payload. Apps Script's JDBC bridge
// rejects oversized SQL strings with "Argument too large: sql" (observed
// on the 2026-06-08 import); 30K chars leaves generous headroom under
// the cap while keeping round-trips low (~10-150 rows per statement
// depending on journey weight).
var IC_SQL_CHUNK_BUDGET_CHARS = 30000;

/**
 * PURE. Splits SQL VALUES tuples into batches whose joined length stays
 * within `budgetChars`. Size-aware because journey rows vary ~30x in
 * size -- a fixed row count can't be both safe and efficient. A single
 * tuple larger than the budget still gets its own batch (journeys are
 * capped at IC_JOURNEY_MAX_EVENTS, so a lone tuple can't approach the
 * actual JDBC cap).
 */
function icChunkTuplesByChars_(tuples, budgetChars) {
  var batches = [];
  var cur = [], len = 0;
  for (var i = 0; i < tuples.length; i++) {
    var t = String(tuples[i]);
    if (cur.length && len + t.length + 1 > budgetChars) {
      batches.push(cur);
      cur = []; len = 0;
    }
    cur.push(t);
    len += t.length + 1;   // +1 for the joining comma
  }
  if (cur.length) batches.push(cur);
  return batches;
}

/**
 * PURE. rawRows = array of Raw Data leg rows (each an array indexed per
 * IC_COL). Returns one record per distinct INBOUND call.
 */
// PURE. Group legs by ROOT call id (Parent if present, else own) -- stitches
// CallForking satellites onto the main call. Shared with the transfer filter
// (transferFilter.js) so both see the same trees.
function icGroupLegsByRoot_(rawRows) {
  var groups = {};
  for (var i = 0; i < (rawRows || []).length; i++) {
    var r = rawRows[i];
    var parent = String(r[IC_COL.PARENT_CALL_ID] == null ? '' : r[IC_COL.PARENT_CALL_ID]).trim();
    var own = String(r[IC_COL.CALL_ID] == null ? '' : r[IC_COL.CALL_ID]).trim();
    if (!own) continue;
    var root = (parent && parent.toUpperCase() !== 'N/A') ? parent : own;
    (groups[root] = groups[root] || []).push(r);
  }
  return groups;
}

// The +/- slack a concurrent-call match allows around the answered talk leg.
var IC_CONCURRENT_SLACK_MS_ = 5000;

/**
 * PURE. The two "who was on a customer call when" indexes the related-call
 * matchers key on, built once per run. Shared with the transfer filter so a
 * transfer is linked to its customer call by exactly the capture's rule.
 *   agentBusy    -- answered talk legs of CAPTURED inbound calls (roots in
 *                   `capturedRoots`), keyed on the agent (icAnswerLegAgent_).
 *   outboundBusy -- answered Outgoing legs to an external number on groups with
 *                   no Incoming leg (outboundCalls.js's notion of an outbound call).
 */
function icBusyIndexes_(groups, capturedRoots) {
  // Index: agent extension -> the captured inbound call they were talking on.
  var agentBusy = [];
  Object.keys(groups).forEach(function (root) {
    if (!capturedRoots[root]) return;   // only captured inbound calls carry a record
    groups[root].forEach(function (l) {
      if (String(l[IC_COL.ANSWERED] == null ? '' : l[IC_COL.ANSWERED]).trim() !== 'Answered'
          || icTimeToSec_(l[IC_COL.TALK]) <= 0) return;
      var who = icAnswerLegAgent_(l);   // S2C-1: CALLEE, or CALLER on the agent's own Outgoing leg
      var as = icParseTs_(l[IC_COL.CONNECTED]), ae = icParseTs_(l[IC_COL.STOP]);
      if (!who || isNaN(as) || isNaN(ae)) return;
      agentBusy.push({ root: root, ext: who.ext, startMs: as, endMs: ae,
                       name: who.name, viaCallee: who.viaCallee });
    });
  });

  // Step 4 (owner ruling 2026-08-24): the SAME index for OUTBOUND calls. An
  // assisting agent's concurrent call is often outbound -- a rep with a patient
  // on the line dials a queue for translation (validated: the 2026-08-21 legs).
  // agentBusy keys on the CALLEE ext, so those agents are invisible to it.
  // Group shape mirrors outboundCalls.js exactly (no Incoming leg + an
  // Answered Outgoing leg to an external number) so the two captures agree on
  // what an outbound call IS.
  var outboundBusy = [];
  Object.keys(groups).forEach(function (root) {
    var g = groups[root];
    var hasIncoming = g.some(icIsCallerIncoming_);   // NX-2: a recording leg is not a caller
    if (hasIncoming) return;
    g.forEach(function (l) {
      if (String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim() !== 'Outgoing') return;
      if (!icExternalNumber_(l[IC_COL.CALLEE])) return;
      if (String(l[IC_COL.ANSWERED] == null ? '' : l[IC_COL.ANSWERED]).trim() !== 'Answered') return;
      if (icTimeToSec_(l[IC_COL.TALK]) <= 0) return;
      var oext = icDigits_(l[IC_COL.CALLER]);
      var os = icParseTs_(l[IC_COL.CONNECTED]), oe = icParseTs_(l[IC_COL.STOP]);
      if (!oext || isNaN(os) || isNaN(oe)) return;
      outboundBusy.push({ root: root, ext: oext, startMs: os, endMs: oe });
    });
  });
  return { agentBusy: agentBusy, outboundBusy: outboundBusy };
}

// PURE. The busy-index entries for extension `ext` whose call spans instant
// `tMs` (+/- the slack), excluding the group the event itself belongs to.
// Callers apply their own uniqueness rule (per call for inbound, per entry
// for outbound) -- this only selects candidates.
function icConcurrentMatches_(busy, ext, tMs, excludeRoot) {
  return (busy || []).filter(function (a) {
    return a.ext === ext && a.root !== excludeRoot
      && tMs >= a.startMs - IC_CONCURRENT_SLACK_MS_ && tMs <= a.endMs + IC_CONCURRENT_SLACK_MS_;
  });
}

// WS-1 preview only: "who -> whom @ HH:MM:SS" for one leg, safe to log -- an
// external party is never named (no number, no CNAM), internal staff and
// queue names are.
function icWaitLegLabel_(leg) {
  if (!leg) return null;
  var who = icExternalNumber_(leg[IC_COL.CALLER]) ? '(external party)'
    : (String(leg[IC_COL.CALLER_NAME] == null ? '' : leg[IC_COL.CALLER_NAME]).trim()
       || ('ext ' + icDigits_(leg[IC_COL.CALLER])));
  var cn = String(leg[IC_COL.CALLEE_NAME] == null ? '' : leg[IC_COL.CALLEE_NAME]).trim();
  var to = icIsQueueName_(cn) ? cn
    : (icExternalNumber_(leg[IC_COL.CALLEE]) ? '(external number)'
       : (cn || ('ext ' + icDigits_(leg[IC_COL.CALLEE]))));
  return who + ' -> ' + to + ' @ ' + (icIsoTime_(icParseTs_(leg[IC_COL.START])) || '?');
}

// `opts.waitDiag` (previewInternalWaitStart only) keeps two scratch fields on
// each record -- the wait measured the PRE-WS-1 way and whose leg started it --
// so the preview can print before/after from ONE build. The capture never sets it.
function buildInboundCallRecords_(rawRows, opts) {
  if (!rawRows || !rawRows.length) return [];
  var waitDiag = !!(opts && opts.waitDiag);

  // 1) Group legs by ROOT call id (icGroupLegsByRoot_).
  var groups = icGroupLegsByRoot_(rawRows);

  var records = [];
  var internalPending = [];   // internal-origin queue records, merged after the R11-N pass
  Object.keys(groups).forEach(function (root) {
    var legs = groups[root].slice().sort(function (a, b) {
      var d = (icParseTs_(a[IC_COL.START]) || 0) - (icParseTs_(b[IC_COL.START]) || 0);
      if (d) return d;
      // Same-second legs (a caller/queue leg + the rings it fanned out to)
      // keep their source LEG_ID order, so a termination leg can't
      // interleave the ring events in the journey (owner note). Journeys
      // already stored in Neon keep their old order until re-imported /
      // backfilled.
      return (Number(a[IC_COL.LEG_ID]) || 0) - (Number(b[IC_COL.LEG_ID]) || 0);
    });

    var incoming = legs.filter(icIsCallerIncoming_);   // NX-2: a recording leg is not a caller
    // Round-16 (owner): an INTERNAL-ORIGIN QUEUE call (an employee dials
    // another dept's queue; every leg Direction=Internal) is captured as a
    // FLAGGED record (isInternal) so the Missed report's "path" journey
    // drill can serve it. JOURNEY-ONLY visibility: every dashboard metric
    // query excludes is_internal rows, so no inbound figure moves. Groups
    // with no queue leg (agent-to-agent internal, outbound-internal noise)
    // stay uncaptured; groups the R11-N transfer enrichment uniquely matches
    // are dropped AFTER that pass (they're already represented on the
    // caller's captured journey).
    var isInternalOrigin = false;
    if (!incoming.length) {
      var touchesQueue = legs.some(function (l) { return icIsQueueName_(l[IC_COL.CALLEE_NAME]); });
      if (!touchesQueue) return;   // not an inbound call (outgoing / internal-only)
      isInternalOrigin = true;
    }

    // Caller number: first external number on an incoming leg; else anonymous
    // if the caller is blank/anon; else skip (internal-incoming noise).
    // Internal-origin calls have no external caller by definition (the
    // record writes with a NULL caller_hash, like Anonymous).
    var callerNumber = null;
    if (!isInternalOrigin) {
      for (var k = 0; k < incoming.length; k++) {
        var n = icExternalNumber_(incoming[k][IC_COL.CALLER]);
        if (n) { callerNumber = n; break; }
      }
      var firstCaller = incoming[0][IC_COL.CALLER];
      if (!callerNumber && !icIsAnonymous_(firstCaller)) return;   // not a real external inbound
    }

    // Disposition. Answered = a real talk leg (Talk>0) marked Answered. The
    // zero-talk queue/IVR/recording legs (which also say "Answered") are
    // excluded by the Talk>0 gate.
    //
    // For an INTERNAL-ORIGIN record the talk leg must also be the
    // ORIGINATOR'S (icLegFromOriginator_) -- one root can hold two people's
    // calls, and a sibling's leg is not an answer to this requester's queue
    // call. External-inbound records keep the whole-tree test unchanged: their
    // legs all descend from the one incoming caller.
    //
    // WHO the originator is comes from the earliest QUEUE leg, not legs[0]:
    // on a shared tree legs[0] can be a colleague's leg that merely started
    // first (the 2026-08-21 sample's Outgoing leg predates the queue leg by
    // seconds), which would scope the test to the wrong person and name the
    // wrong requester in the drill. The leg that dialed the queue IS the one
    // that placed this call. Timing fields (callStart/callDate/waitSeconds)
    // deliberately still key on legs[0] -- this changes identity, not the
    // record's clock.
    var originLeg = legs[0];
    if (isInternalOrigin) {
      for (var ol = 0; ol < legs.length; ol++) {
        if (icIsQueueName_(legs[ol][IC_COL.CALLEE_NAME])) { originLeg = legs[ol]; break; }
      }
    }
    var originExtForDisp = isInternalOrigin ? icDigits_(originLeg[IC_COL.CALLER]) : '';
    var originNameForDisp = isInternalOrigin ? icOriginAgentName_(originLeg) : null;
    var answered = legs.some(function (l) {
      if (icTimeToSec_(l[IC_COL.TALK]) <= 0
          || String(l[IC_COL.ANSWERED] == null ? '' : l[IC_COL.ANSWERED]).trim() !== 'Answered') {
        return false;
      }
      return isInternalOrigin
        ? icLegFromOriginator_(l, originExtForDisp, originNameForDisp)
        : true;
    });
    // Same shared-tree hazard on the abandon side: PREFER the originator's own
    // abandoned leg (its ABANDONED/Departments cells are what abandonStage
    // reads), falling back to the unscoped search so a fan-out leg carrying the
    // flag can never cost us an abandon. The fallback is safe because
    // abandonLeg is only consulted when nothing answered.
    var abandonLeg = null, abandonLegAny = null;
    for (var a = 0; a < legs.length; a++) {
      if (String(legs[a][IC_COL.ABANDONED] == null ? '' : legs[a][IC_COL.ABANDONED]).trim() !== 'Abandoned') continue;
      if (!abandonLegAny) abandonLegAny = legs[a];
      if (!isInternalOrigin
          || icLegFromOriginator_(legs[a], originExtForDisp, originNameForDisp)) {
        abandonLeg = legs[a]; break;
      }
    }
    if (!abandonLeg) abandonLeg = abandonLegAny;
    var abandoned = !answered && !!abandonLeg;
    var disposition = answered ? 'answered' : (abandoned ? 'abandoned' : 'missed');
    var abandonStage = null;
    if (abandoned) {
      // R5 (owner): three stages now -- 'queue', 'direct', 'ivr'. The old
      // queue-else-ivr split lumped every abandoned DIRECT call (caller
      // dialed an agent's DID, it rang, they hung up) into 'ivr', inflating
      // the report's "Abandoned in IVR" tile to ~25% of calls. Discriminator:
      // an agent/person leg carries a real Departments value; IVR /
      // auto-attendant legs don't (the same signal finalDept relies on).
      // Old rows heal on a force re-import within the Call_Legs retention.
      var abCallee = String(abandonLeg[IC_COL.CALLEE_NAME] == null ? '' : abandonLeg[IC_COL.CALLEE_NAME]).trim();
      var abDept   = String(abandonLeg[IC_COL.DEPARTMENTS] == null ? '' : abandonLeg[IC_COL.DEPARTMENTS]).trim();
      if (icIsQueueName_(abCallee)) abandonStage = 'queue';
      else if (abDept && abDept.toUpperCase() !== 'N/A') abandonStage = 'direct';
      else abandonStage = 'ivr';
    }

    // Abandoned-on-hold: for inbound the customer is the CALLER, so the
    // signal is Caller Disconnect On Hold = TRUE on an incoming leg. This is
    // independent of `answered` (you can be answered THEN dropped on hold).
    // P22 (the shared-leg-tree rule, the R17b field family's fourth pair):
    // on an internal-origin tree `legs[0]` can be a SIBLING's leg (a warm
    // transfer merges two people's legs under one root) and a max over ALL
    // legs can inherit a colleague's customer's hold -- scope both fields to
    // the REQUESTER's own legs, like `answered` already does
    // (icLegFromOriginator_). Falls back to the old inputs when no
    // originator leg matches (the abandon-leg PREFER-fallback discipline),
    // so a match failure can never blank the fields. External inbound
    // records are untouched -- every leg there descends from the caller.
    var ownLegs = isInternalOrigin
      ? legs.filter(function (l) { return icLegFromOriginator_(l, originExtForDisp, originNameForDisp); })
      : null;
    var abandonedOnHold = (isInternalOrigin ? (ownLegs.length ? ownLegs : [legs[0]]) : incoming)
      .some(function (l) { return icIsTrue_(l[IC_COL.CALLER_DISC_ON_HOLD]); });

    // Hold time the caller was parked (max across the caller's own legs).
    var holdSeconds = 0;
    (isInternalOrigin ? (ownLegs.length ? ownLegs : legs) : legs)
      .forEach(function (l) { holdSeconds = Math.max(holdSeconds, icTimeToSec_(l[IC_COL.CALLEE_HOLD_DURATION])); });

    // Queue journey (ordered distinct A_Q_* legs).
    var queues = [];
    legs.forEach(function (l) {
      var cn = String(l[IC_COL.CALLEE_NAME] == null ? '' : l[IC_COL.CALLEE_NAME]).trim();
      if (icIsQueueName_(cn) && queues.indexOf(cn) === -1) queues.push(cn);
    });

    // PIPE-13 (broad-scan 2026-10-12, the P22 rule): on an internal-origin
    // tree the first answered talk leg can be a SIBLING's (a warm transfer
    // merges two people's legs under one root), so final_dept and the wait's
    // end point came from someone else's call. `answered` is already scoped
    // to the requester's legs; these two loops now read the same scope.
    // External inbound records keep every leg (all descend from the caller).
    var answerScope = isInternalOrigin ? (ownLegs.length ? ownLegs : legs) : legs;

    // Final dept = the answering talk leg's Departments (if answered).
    var finalDept = null;
    if (answered) {
      for (var d = 0; d < answerScope.length; d++) {
        if (icTimeToSec_(answerScope[d][IC_COL.TALK]) > 0
            && String(answerScope[d][IC_COL.ANSWERED]).trim() === 'Answered') {
          var dep = String(answerScope[d][IC_COL.DEPARTMENTS] == null ? '' : answerScope[d][IC_COL.DEPARTMENTS]).trim();
          if (dep && dep.toUpperCase() !== 'N/A') { finalDept = dep; break; }
        }
      }
    }

    // Dial-in (DID / marketing line) -- first non-N/A on an incoming leg.
    // DID-5 (owner 2026-12-16): on a call an employee placed and then handed
    // to a colleague, 8x8 writes the OUTSIDE party's own number in col Q of
    // the hand-over leg -- a caller's number, never a company line (INV-62),
    // so a col Q equal to any leg's caller is skipped, as is one under 10
    // digits (an extension). Same rule as dcDialInAnnotate_.
    var dialIn = null;
    var icCallers = {};
    legs.forEach(function (l) {
      var cd = icDigits_(l[IC_COL.CALLER]);
      if (cd.length >= 10) icCallers[cd.slice(-10)] = true;
    });
    for (var q = 0; q < incoming.length; q++) {
      var di = icDigits_(incoming[q][IC_COL.DIAL_IN]);
      if (di.length < 10 || icCallers[di.slice(-10)]) continue;
      dialIn = di; break;
    }

    // R5 (owner): first PERSON the call rang -- the callee of the first
    // non-queue leg that carries a real Departments value (IVR/menu legs
    // don't). Feeds the Inbound report's derived dial-in labeling: a
    // direct-DID line's dominant first_agent names the line's owner.
    // Phone-shaped callee names are skipped (PHI: never store a raw number).
    var firstAgent = null;
    var firstRingSec = null;
    for (var fa = 0; fa < legs.length; fa++) {
      var facn = String(legs[fa][IC_COL.CALLEE_NAME] == null ? '' : legs[fa][IC_COL.CALLEE_NAME]).trim();
      if (!facn || facn.toUpperCase() === 'N/A') continue;
      if (icIsQueueName_(facn)) continue;
      if (/^\+?[\d\s\-().]{7,}$/.test(facn)) continue;
      // S2C-1 (broad-scan 2026-09-23): a leg whose CALLEE is an external
      // number names the EXTERNAL party, not an agent -- on an answered queue
      // call the agent's own Outgoing talk leg carries the caller's CNAM here
      // AND the agent's Departments value, so first_agent stored a customer's
      // raw name (the journey masks the same leg to initials, P-11/IMP-12) and
      // the dial-in labels / AgentDay's degraded tier keyed on it.
      if (icExternalNumber_(legs[fa][IC_COL.CALLEE])) continue;
      var fad = String(legs[fa][IC_COL.DEPARTMENTS] == null ? '' : legs[fa][IC_COL.DEPARTMENTS]).trim();
      if (!fad || fad.toUpperCase() === 'N/A') continue;
      firstAgent = facn.slice(0, IC_JOURNEY_NAME_MAX);
      firstRingSec = icFirstRingSec_(legs[fa]);
      break;
    }

    // Wait seconds: from first incoming Start to the first answer Connected,
    // or to the abandon Stop.
    var firstStart = icParseTs_((isInternalOrigin ? legs[0] : incoming[0])[IC_COL.START]);
    // WS-1 (owner 2026-10-12, the Batch 8 follow-on): on an internal-origin
    // record the wait STARTS at the requester's queue leg (originLeg), not
    // legs[0] -- on a merged tree legs[0] can be a colleague's leg that began
    // minutes earlier, so their whole conversation read as queue wait. Only the
    // wait moves: call_start / call_date and the related-call cross-ref keep
    // firstStart (the record's clock). External records are unchanged.
    var waitStart = firstStart;
    if (isInternalOrigin) {
      var originStartMs = icParseTs_(originLeg[IC_COL.START]);
      if (!isNaN(originStartMs)) waitStart = originStartMs;
    }
    var endMs = NaN;
    if (answered) {
      for (var w = 0; w < answerScope.length; w++) {   // PIPE-13: the requester's own answer
        if (icTimeToSec_(answerScope[w][IC_COL.TALK]) > 0
            && String(answerScope[w][IC_COL.ANSWERED]).trim() === 'Answered') {
          endMs = icParseTs_(answerScope[w][IC_COL.CONNECTED]); break;
        }
      }
    } else if (abandonLeg) {
      endMs = icParseTs_(abandonLeg[IC_COL.STOP]);
    }
    var waitSeconds = (!isNaN(waitStart) && !isNaN(endMs))
      ? Math.max(0, Math.round((endMs - waitStart) / 1000)) : null;

    var callDate = icIsoDate_(firstStart);

    var rec = {
      callId:          root,
      isInternal:      isInternalOrigin,
      // Scratch for the related-call cross-ref (deleted before return):
      _originExt:      isInternalOrigin ? (originExtForDisp || null) : null,
      _startMs:        isInternalOrigin ? firstStart : null,
      callDate:        callDate,
      callStart:       icIsoTime_(firstStart),
      callerNumber:    callerNumber,           // null = anonymous (hashed later)
      dialIn:          dialIn,
      disposition:     disposition,
      abandonStage:    abandonStage,
      abandonedOnHold: abandonedOnHold,
      holdSeconds:     holdSeconds,
      waitSeconds:     waitSeconds,
      entryQueue:      queues.length ? queues[0] : null,
      finalQueue:      queues.length ? queues[queues.length - 1] : null,
      finalDept:       finalDept,
      firstAgent:      firstAgent,
      // FO-1: how long THAT person's phone rang -- the direct-line callback
      // figures' misdial filter (OutboundReport.gs). NULL when unknown.
      firstRingSec:    firstRingSec,
      // ORIGINATOR (internal-origin records only). `firstAgent` derives from
      // the CALLEE name across the group's legs, and an internal-origin group's
      // only callee IS the queue -- which icIsQueueName_ skips -- so these
      // records carried NO indication of who placed the call. The receiving
      // dept's path drill then read "an internal call abandoned in your queue"
      // with no actionable content. The originating agent sits in the CALLER
      // columns of the group's first leg (validated against the owner's
      // 2026-08-21 sample: "Marie (Muskaan) Jindal" / "Field Operations
      // (Market Activity)"). Employee name + the raw CDR org label, same PHI
      // class as firstAgent; a phone-shaped caller name is never stored.
      // NULL on every externally-originated record, so nothing else moves.
      originAgent:     isInternalOrigin ? originNameForDisp : null,
      originDept:      isInternalOrigin ? icOriginDeptLabel_(originLeg) : null,
      numQueues:       queues.length,
      numTransfers:    Math.max(0, queues.length - 1),
      journey:         icBuildJourney_(legs, { callerNumber: callerNumber, markHoldHangup: true })
    };
    if (waitDiag) {
      // The wait the pre-WS-1 rule stored, and whose leg each rule started at.
      rec._waitFirstLeg = (!isNaN(firstStart) && !isNaN(endMs))
        ? Math.max(0, Math.round((endMs - firstStart) / 1000)) : null;
      var firstLeg = isInternalOrigin ? legs[0] : incoming[0];
      rec._waitOldStartLeg = icWaitLegLabel_(firstLeg);
      rec._waitNewStartLeg = icWaitLegLabel_(isInternalOrigin ? originLeg : firstLeg);
      rec._waitStartIsQueueLeg = !isInternalOrigin || firstLeg === originLeg;
    }
    (isInternalOrigin ? internalPending : records).push(rec);
  });

  // --- Internal-transfer path enrichment (journey-only, strictly additive) ---
  // When an agent ANSWERS an inbound call and TRANSFERS the caller to a queue,
  // that transfer is a SEPARATE internal-only leg group (no Incoming leg) which
  // the record builder drops. If the caller then ABANDONS in the transferred-to
  // queue, the abandon is invisible on the caller's captured inbound journey --
  // it just ends where the agent transferred out. This pass cross-references
  // each such internal queue-abandon to the answering agent's concurrent
  // captured inbound call and, ONLY on a UNIQUE match (exactly one captured
  // inbound the agent was on, Answered + Talk>0, overlapping the abandon within
  // +/-5s), appends one synthetic transfer-abandon event to THAT call's journey.
  //
  // Contract (deliberately conservative -- the read-only diagnostic
  // `previewInternalTransferPaths` settled these before this shipped):
  //   * JOURNEY-ONLY. disposition / counts / entryQueue / finalQueue /
  //     numQueues / numTransfers are NEVER touched -- no metric impact.
  //   * UNIQUE-MATCH-ONLY. 0 matches (no captured inbound found) or >1 (the
  //     agent was on two concurrent inbound calls) -> left as-is; the path
  //     simply isn't reconstructed. It never guesses.
  //   * PURE + DETERMINISTIC over rawRows, so a re-import reproduces the same
  //     journey (idempotent under the ON CONFLICT upsert).
  var recordByRoot = {};
  var enrichedRoots = {};
  records.forEach(function (rr) { recordByRoot[rr.callId] = rr; });

  var busy = icBusyIndexes_(groups, recordByRoot);
  var agentBusy = busy.agentBusy, outboundBusy = busy.outboundBusy;

  Object.keys(groups).forEach(function (root) {
    if (recordByRoot[root]) return;    // captured inbound -> not a transfer-abandon source
    var g = groups[root];
    var ab = null;
    for (var ci = 0; ci < g.length; ci++) {
      if (String(g[ci][IC_COL.ABANDONED] == null ? '' : g[ci][IC_COL.ABANDONED]).trim() === 'Abandoned'
          && icIsQueueName_(g[ci][IC_COL.CALLEE_NAME])) { ab = g[ci]; break; }
    }
    if (!ab) return;
    var xext = icDigits_(ab[IC_COL.CALLER]);           // the agent who placed the transfer
    if (!xext) return;
    var tMs = icParseTs_(ab[IC_COL.START]);
    if (isNaN(tMs)) return;
    var matches = icConcurrentMatches_(agentBusy, xext, tMs, root);
    // 0 calls = no path; >1 CALLS = ambiguous -> no guessing. Counted per
    // call (icDistinctRoots_): the agent's ring leg + own talk leg on ONE
    // call are one candidate, not two.
    if (icDistinctRoots_(matches).length !== 1) return;
    var pick = icPickAgentEntry_(matches);
    var rec = recordByRoot[pick.root];
    if (!rec || !rec.journey || rec.journey.length >= IC_JOURNEY_MAX_EVENTS) return;
    var qn = String(ab[IC_COL.CALLEE_NAME] == null ? '' : ab[IC_COL.CALLEE_NAME]).trim();
    var stopMs = icParseTs_(ab[IC_COL.STOP]);
    var ev = {
      t: icIsoTime_(tMs),
      name: qn.slice(0, IC_JOURNEY_NAME_MAX),
      kind: 'queue',
      abandoned: true,
      transfer: true                                   // cross-referenced enrichment, not an in-call leg
    };
    if (!isNaN(stopMs)) ev.secs = Math.max(0, Math.round((stopMs - tMs) / 1000));
    rec.journey.push(ev);
    // Round-17: remember WHAT matched, not merely THAT it did -- the standalone
    // internal record below is now written (not dropped) and reconstructs the
    // ORIGIN hop from exactly these fields.
    enrichedRoots[root] = {
      callerRoot:  pick.root,
      agentExt:    xext,
      agentName:   pick.name || '',
      originQueue: String(rec.entryQueue || '').trim(),
      originStart: rec.callStart || null,
      answerT:     icIsoTime_(pick.startMs),
      answerTalk:  Math.max(0, Math.round((pick.endMs - pick.startMs) / 1000))
    };
  });

  // Round-17 (owner ruling, reverses the Round-16 drop): an internal-origin
  // queue record is ALWAYS written, including when the R11-N pass above
  // matched it to a caller's journey.
  //
  // Round-16 dropped the matched ones as a "double-tell" -- correct about the
  // duplication, wrong about the audience. The two records serve two DIFFERENT
  // depts: the caller's journey belongs to the ORIGIN dept (CSR sees "answered
  // -> transferred out -> abandoned"), while the abandon itself lands in the
  // RECEIVING dept's numbers, whose Missed report renders a "path" button off
  // the DQE queue-only sentinel (any abandon with wait > 60s, no internal/
  // external distinction). Dropping the record made that button resolve to
  // `not-captured` -- so the BETTER the matcher worked, the more reliably the
  // receiving dept's drill failed. Measured 2026-08-21: 10 of 11 candidates
  // uniquely matched, 6 of them past the DQE 60s threshold.
  //
  // Metric-safe by construction: every dashboard metric query excludes
  // is_internal rows, and getCallJourney is the sole consumer that does not.
  internalPending.forEach(function (ir) {
    var xfer = enrichedRoots[ir.callId];
    if (xfer) {
      // The matched case: link the caller's call and PREPEND the reconstructed
      // origin hop (origin queue -> answering agent) so the receiving dept's
      // drill reads as one continuous path instead of starting mid-story.
      // Events carry `transfer:true` + `origin:true` as provenance -- they are
      // cross-referenced, not legs of THIS call group. Same synthesis the
      // R11-N append already does in the other direction.
      ir.relatedCallId = xfer.callerRoot;
      ir.relatedCallKind = 'inbound';
      var head = [];
      if (xfer.originQueue) {
        head.push({ t: xfer.originStart, name: xfer.originQueue.slice(0, IC_JOURNEY_NAME_MAX),
                    kind: 'queue', transfer: true, origin: true });
      }
      head.push({ t: xfer.answerT,
                  name: (xfer.agentName || ('ext ' + xfer.agentExt)).slice(0, IC_JOURNEY_NAME_MAX),
                  kind: 'answer', talk: xfer.answerTalk, transfer: true, origin: true });
      ir.journey = head.concat(ir.journey || []).slice(0, IC_JOURNEY_MAX_EVENTS);
    } else if (ir._originExt && ir._startMs != null && !isNaN(ir._startMs)) {
      // Round-16b (owner): when the ORIGINATING employee placed this internal
      // queue call WHILE answering a captured inbound call (the internal
      // start nested in their answered talk-leg window, same ±5s slack as
      // the R11-N matcher -- the customer parked on hold), link that call so
      // the path drill can present the full context. UNIQUE match only; an
      // ambiguous or absent match leaves the record standalone.
      var ctxMatches = icConcurrentMatches_(agentBusy, ir._originExt, ir._startMs, ir.callId);
      var ctxRoots = icDistinctRoots_(ctxMatches);   // S2C-1: unique per CALL
      if (ctxRoots.length === 1) {
        ir.relatedCallId = ctxRoots[0];
        ir.relatedCallKind = 'inbound';
      } else if (!ctxRoots.length) {
        // Step 4: no concurrent captured INBOUND -> try the requester's
        // concurrent OUTBOUND call (the assist-during-outbound shape). Same
        // unique-match-only discipline: 0 or >1 leaves the record unlinked
        // rather than guessing. An inbound match always WINS -- it is the
        // stronger relationship (the customer was handed over, not merely
        // co-present).
        var obMatches = icConcurrentMatches_(outboundBusy, ir._originExt, ir._startMs, ir.callId);
        if (obMatches.length === 1) {
          ir.relatedCallId = obMatches[0].root;
          ir.relatedCallKind = 'outbound';
        }
      }
    }
    records.push(ir);
  });
  records.forEach(function (rr) { delete rr._originExt; delete rr._startMs; });
  internalPending.forEach(function (rr) { delete rr._originExt; delete rr._startMs; });

  // IXT-1: consults, attempts and hand-overs to a PERSON (journey-only).
  // OXT-1: the outbound capture's live intervals + calls, for the cross-capture
  // checks (an agent on an inbound and an outbound call at once; a transfer
  // target named by one of each).
  var outboundSources = {};
  outboundBusy.forEach(function (e) { outboundSources[e.root] = true; });
  icPersonTransferEnrich_(groups, recordByRoot, agentBusy, opts && opts.ixtStats,
    { otherBusy: outboundBusy, otherSources: outboundSources });

  // CNH-7: LAST, so every pass above saw these records exactly as before.
  icMarkPlacedHandOvers_(records, groups, rawRows);
  return records;
}

/**
 * CNH-7 (cycle 262, scan F4's inbound half; owner ruling 2026-12-22: "keep it
 * and mark it"). A call an EMPLOYEE placed and then handed to a colleague is
 * still captured -- the colleague did take a live call, and the journey, Caller
 * Lookup and the agent-day view should show it -- but it is not a call a
 * customer placed, so it must not count in any inbound figure. It is MARKED
 * the way an internal-origin call already is, in columns that already exist:
 *   is_internal       = TRUE   -- every inbound metric query excludes these rows
 *   origin_agent/dept = the PLACER (the dial leg's caller; roster-canonical
 *                       like every origin agent, PC-1), null when unnamed
 *   related_call_id   = its OWN call id, related_call_kind = 'outbound' --
 *                       the placer's outbound record of the same call (CNH-3)
 * That self-link is what tells a hand-over from an internal request: no other
 * record's related call is itself. Nothing else on the record moves -- its
 * disposition, first agent, wait, caller hash and journey are the external
 * reading it always had. The shape is icPlacedHandOverRoots_, the rule the
 * outbound capture and the Direct build share. `handOver` is for callers of
 * this builder (the diagnostics); it is not stored. Not retroactive.
 */
function icMarkPlacedHandOvers_(records, groups, rawRows) {
  var placed = icPlacedHandOverRoots_(rawRows);
  var n = 0;
  (records || []).forEach(function (r) {
    var at = placed[r.callId];
    if (at == null || r.isInternal) return;
    var dial = null, dialT = NaN;
    (groups[r.callId] || []).forEach(function (l) {
      if (String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim() !== 'Outgoing') return;
      if (!icExternalNumber_(l[IC_COL.CALLEE])) return;
      var t = icParseTs_(l[IC_COL.START]);
      if (isNaN(t) || t >= at) return;
      if (isNaN(dialT) || t < dialT) { dialT = t; dial = l; }
    });
    r.isInternal = true;
    r.handOver = true;
    r.originAgent = dial ? icOriginAgentName_(dial) : null;
    r.originDept = dial ? icOriginDeptLabel_(dial) : null;
    r.relatedCallId = r.callId;
    r.relatedCallKind = 'outbound';
    n++;
  });
  if (n) records._handOversMarked = n;
  return n;
}

// ---- IXT-1 (owner 2026-10-27): transfers and consults to a PERSON ------------
// R11-N follows an agent's transfer into a QUEUE. A transfer or consult to a
// colleague's extension is a separate internal call the capture dropped, so
// Caller Lookup stopped at the agent who answered. This pass appends, to the
// captured call's journey, JOURNEY-ONLY (disposition / final dept / wait /
// counts never move -- every added event carries `transfer:true`, which the
// journey-end / queue-wait SQL, Agent Day and the agent app all skip):
//   LINKED  -- the call named in this call's Transfer To Call ID (col P; a
//              call naming itself ignored, the OBX-1 rule): the consult with
//              the colleague (`consult:true`, talk up to the hand-over) and
//              the colleague's leg with the caller (`handover:true`).
//   TIMING  -- every other internal call DIALLED from the answering agent's
//              extension while they were live on this call (their answered
//              leg +/- the concurrent slack), whoever it rang, each its own
//              event: no answer (`missed`, `voicemail` when it fell to
//              voicemail) or an answered consult. Only when the agent was on
//              exactly ONE captured call then (icDistinctRoots_).
// Excluded: groups with an Incoming leg (a captured call), a queue leg (R11-N's),
// or -- timing only -- a leg to an outside number (an outbound call; an
// unlinked hand-over is OBX-2's case). Only DIAL legs count (CALLER and
// CALLEE both bare extensions): recording / voicemail / forking legs never do.
function icIsBareExt_(v) { return /^\d{1,6}$/.test(String(v == null ? '' : v).trim()); }

function icIxtName_(raw, ext) {
  var n = String(raw == null ? '' : raw).trim();
  if (!n || n.toUpperCase() === 'N/A' || /^\+?[\d\s\-().]{7,}$/.test(n)) n = ext ? 'ext ' + ext : '(unknown)';
  return n.slice(0, IC_JOURNEY_NAME_MAX);
}

/** PURE. The journey events one internal group adds, or null when it adds none. */
function icIxtGroupEvents_(g, opts) {
  var dir = function (l) { return String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim(); };
  var isAns = function (l) {
    return icTimeToSec_(l[IC_COL.TALK]) > 0
      && String(l[IC_COL.ANSWERED] == null ? '' : l[IC_COL.ANSWERED]).trim() === 'Answered';
  };
  var legs = g.slice().sort(function (a, b) {
    return ((icParseTs_(a[IC_COL.START]) || 0) - (icParseTs_(b[IC_COL.START]) || 0))
      || ((Number(a[IC_COL.LEG_ID]) || 0) - (Number(b[IC_COL.LEG_ID]) || 0));
  });
  var dials = legs.filter(function (l) {
    return dir(l) === 'Internal' && icIsBareExt_(l[IC_COL.CALLER]) && icIsBareExt_(l[IC_COL.CALLEE]);
  });
  var handover = null;
  if (opts.linked) {
    for (var h = 0; h < legs.length; h++) {
      if (dir(legs[h]) === 'Outgoing' && icExternalNumber_(legs[h][IC_COL.CALLEE]) && isAns(legs[h])) {
        if (opts.callerNumber && icExternalNumber_(legs[h][IC_COL.CALLEE]) !== opts.callerNumber) continue;
        handover = legs[h]; break;
      }
    }
  }
  var handMs = handover ? (icParseTs_(handover[IC_COL.CONNECTED]) || icParseTs_(handover[IC_COL.START])) : NaN;
  var voicemail = legs.some(function (l) { return /voice ?mail/i.test(String(l[IC_COL.CALLEE] == null ? '' : l[IC_COL.CALLEE])); });
  var events = [], consulted = false;
  dials.forEach(function (l) {
    var name = icIxtName_(l[IC_COL.CALLEE_NAME], icDigits_(l[IC_COL.CALLEE]));
    var startMs = icParseTs_(l[IC_COL.START]);
    if (isAns(l)) {
      if (consulted) return;   // one consult per call (later answered legs are the same conversation)
      consulted = true;
      var connMs = icParseTs_(l[IC_COL.CONNECTED]);
      if (isNaN(connMs)) connMs = startMs;
      var talk = icTimeToSec_(l[IC_COL.TALK]);
      if (!isNaN(handMs) && !isNaN(connMs) && handMs >= connMs) talk = Math.min(talk, Math.round((handMs - connMs) / 1000));
      events.push({ t: icIsoTime_(connMs), name: name, kind: 'answer', talk: talk, transfer: true, consult: true });
    } else if (String(l[IC_COL.MISSED] == null ? '' : l[IC_COL.MISSED]).trim() === 'Missed') {
      var stopMs = icParseTs_(l[IC_COL.STOP]);
      var ev = { t: icIsoTime_(startMs), name: name, kind: 'leg', missed: true, transfer: true };
      if (!isNaN(startMs) && !isNaN(stopMs)) ev.secs = Math.max(0, Math.round((stopMs - startMs) / 1000));
      if (voicemail) ev.voicemail = true;
      events.push(ev);
    }
  });
  if (handover) {
    var hs = icParseTs_(handover[IC_COL.STOP]);
    var hev = { t: icIsoTime_(handMs), name: icIxtName_(handover[IC_COL.CALLER_NAME], icDigits_(handover[IC_COL.CALLER])),
                kind: 'answer', talk: icTimeToSec_(handover[IC_COL.TALK]), transfer: true, handover: true };
    if (!isNaN(hs) && !isNaN(handMs)) hev.secs = Math.max(0, Math.round((hs - handMs) / 1000));
    events.push(hev);
  }
  return events.length ? { events: events, firstMs: dials.length ? icParseTs_(dials[0][IC_COL.START]) : handMs,
                           agentExt: dials.length ? icDigits_(dials[0][IC_COL.CALLER]) : '' } : null;
}

/** Merges `adds` into `journey` by time (ties after the existing event), under the event cap. */
function icMergeJourneyEvents_(journey, adds) {
  adds.slice().sort(function (a, b) { return a.t < b.t ? -1 : (a.t > b.t ? 1 : 0); }).forEach(function (ev) {
    if (journey.length >= IC_JOURNEY_MAX_EVENTS) return;
    var at = journey.length;
    for (var i = 0; i < journey.length; i++) { if (journey[i] && journey[i].t > ev.t) { at = i; break; } }
    journey.splice(at, 0, ev);
  });
}

// OXT-1: how long the call had been connected when a timing-only attempt was
// placed -- the long-hold risk (an attempt 25 minutes into an insurer hold is
// likelier to be about something else than one a minute in).
var IC_IXT_SINCE_BUCKETS_ = [['<2m', 120], ['2-10m', 600], ['10-30m', 1800], ['30m+', Infinity]];

/**
 * PURE (mutates the captured records' journeys). Shared by BOTH captures
 * (IXT-1 inbound, OXT-1 outbound): `recordByRoot` / `agentBusy` are THIS
 * capture's records and live intervals; `opts`:
 *   otherBusy      -- the OTHER capture's live intervals (icBusyIndexes_), so an
 *                     agent live on an inbound AND an outbound call at once is
 *                     ambiguous in both (OXT-1 cross-capture check);
 *   otherSources   -- {root: true} of the other capture's calls, so an internal
 *                     call named in Transfer To Call ID by two different calls
 *                     (one per capture) is claimed by neither;
 *   handoverNumber -- fn(record) -> the outside number the hand-over leg rings
 *                     (inbound: the caller; outbound: the number dialled).
 * `stats` (optional, the diagnostic's) is filled with: linked, timing,
 * ambiguous (of which twoCalls = inbound + outbound at once), outsideSkipped,
 * calls (captured calls that gained an event), attemptsPerCall {1, 2, '3+'}
 * over timing attempts, sinceConnect {<2m, 2-10m, 10-30m, 30m+} per timing
 * attempt, samples { linked: [...], timing: [...] }.
 */
function icPersonTransferEnrich_(groups, recordByRoot, agentBusy, stats, opts) {
  opts = opts || {};
  var otherBusy = opts.otherBusy || [];
  var otherSources = opts.otherSources || {};
  var handNo = opts.handoverNumber || function (rec) { return rec.callerNumber || null; };
  var st = stats || {};
  ['linked', 'timing', 'ambiguous', 'twoCalls', 'outsideSkipped', 'calls'].forEach(function (k) { st[k] = st[k] || 0; });
  st.attemptsPerCall = st.attemptsPerCall || { 1: 0, 2: 0, '3+': 0 };
  st.sinceConnect = st.sinceConnect || {};
  IC_IXT_SINCE_BUCKETS_.forEach(function (b) { st.sinceConnect[b[0]] = st.sinceConnect[b[0]] || 0; });
  st.samples = st.samples || { linked: [], timing: [] };
  var cell = function (v) { var x = String(v == null ? '' : v).trim(); return (!x || x.toUpperCase() === 'N/A') ? '' : x; };
  var dir = function (l) { return String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim(); };
  var rootOf = {};
  Object.keys(groups).forEach(function (root) {
    groups[root].forEach(function (l) { var own = cell(l[IC_COL.CALL_ID]); if (own) rootOf[own] = root; });
  });
  // Col P: target group -> the ONE call naming it -- across BOTH captures, so a
  // target two calls claim (one inbound, one outbound) goes to neither.
  var linkedTo = {};
  Object.keys(recordByRoot).concat(Object.keys(otherSources)).forEach(function (r) {
    (groups[r] || []).forEach(function (l) {
      var t = cell(l[IC_COL.TRANSFER_TO]);
      if (!t) return;
      var tr = rootOf[t] || t;
      if (tr === r || !groups[tr]) return;
      if (linkedTo[tr] && linkedTo[tr] !== r) linkedTo[tr] = '#ambiguous';
      else linkedTo[tr] = r;
    });
  });
  var adds = {}, timingPer = {};
  Object.keys(groups).forEach(function (root) {
    if (recordByRoot[root]) return;
    var g = groups[root];
    if (g.some(icIsCallerIncoming_)) return;   // NX-2
    if (g.some(function (l) { return icIsQueueName_(l[IC_COL.CALLEE_NAME]); })) return;   // R11-N's
    var target = linkedTo[root];
    if (target === '#ambiguous') { st.ambiguous++; return; }
    if (target && !recordByRoot[target]) return;   // the other capture's
    if (target) {
      var rec = recordByRoot[target];
      var ge = icIxtGroupEvents_(g, { linked: true, callerNumber: handNo(rec) });
      if (!ge) return;
      (adds[target] = adds[target] || []).push.apply(adds[target], ge.events);
      st.linked++;
      if (st.samples.linked.length < 5) st.samples.linked.push(target + ' <- ' + root);
      return;
    }
    if (g.some(function (l) { return icExternalNumber_(l[IC_COL.CALLEE]) || icExternalNumber_(l[IC_COL.CALLER]); })) {
      if (g.some(function (l) { return dir(l) === 'Internal' && icIsBareExt_(l[IC_COL.CALLER]) && icIsBareExt_(l[IC_COL.CALLEE]); })) st.outsideSkipped++;
      return;
    }
    var te = icIxtGroupEvents_(g, { linked: false });
    if (!te || !te.agentExt || isNaN(te.firstMs)) return;
    var ownM = icConcurrentMatches_(agentBusy, te.agentExt, te.firstMs, root);
    var roots = icDistinctRoots_(ownM);
    var others = icDistinctRoots_(icConcurrentMatches_(otherBusy, te.agentExt, te.firstMs, root));
    if (roots.length + others.length > 1) {
      st.ambiguous++;
      if (roots.length && others.length) st.twoCalls++;
      return;
    }
    if (roots.length !== 1 || !recordByRoot[roots[0]]) return;
    (adds[roots[0]] = adds[roots[0]] || []).push.apply(adds[roots[0]], te.events);
    timingPer[roots[0]] = (timingPer[roots[0]] || 0) + 1;
    st.timing++;
    var connAt = Math.min.apply(null, ownM.map(function (m) { return m.startMs; }));
    var since = Math.max(0, (te.firstMs - connAt) / 1000);
    for (var bi = 0; bi < IC_IXT_SINCE_BUCKETS_.length; bi++) {
      if (since < IC_IXT_SINCE_BUCKETS_[bi][1]) { st.sinceConnect[IC_IXT_SINCE_BUCKETS_[bi][0]]++; break; }
    }
    if (st.samples.timing.length < 5) st.samples.timing.push(roots[0] + ' <- ' + root);
  });
  Object.keys(adds).forEach(function (r) {
    var rec = recordByRoot[r];
    if (!rec.journey) rec.journey = [];
    icMergeJourneyEvents_(rec.journey, adds[r]);
    st.calls++;
  });
  Object.keys(timingPer).forEach(function (r) {
    var n = timingPer[r];
    st.attemptsPerCall[n >= 3 ? '3+' : n]++;
  });
  return st;
}

// ---- Neon mirror (best-effort; reuses neonWrite.js helpers) ------------------

/**
 * Builds inbound-call records from the Raw Data values and mirrors them to
 * Neon's `inbound_calls`. Best-effort: never throws into the import caller.
 * Idempotent via ON CONFLICT (call_date, call_id) DO UPDATE, so re-imports
 * refresh. caller_hash uses cdrHashPhone_ (matches insurance_numbers +
 * call_history_phones); null for anonymous callers.
 *
 * L2 / IMP-5: `opts.authoritative` makes the write a per-date REPLACE -- it
 * DELETEs the payload's distinct call_dates (in the SAME transaction) before
 * the upsert, so a shrinking re-import (one that DROPS a call_id) can't leave a
 * phantom row behind. `inbound_calls` has NO sheet primary AND is dashboard-read
 * (Inbound report / heatmap / Caller Lookup), so an upsert-only mirror kept a
 * removed call counting forever (the IMP-5 problem, previously unaddressed for
 * inbound). Pass it ONLY from complete-per-date callers: the daily import
 * (full Raw Data re-export) + the per-date backfill/deferred path (one
 * Call_Legs sheet). A partial-set caller must NOT pass it. (An extreme
 * date-goes-to-ZERO-inbound re-import can't be cleared this way -- an empty
 * payload carries no date to delete; that corner keeps the old upsert
 * behavior.)
 *
 * P-1: `opts.expectedDateIso` ('YYYY-MM-DD') is the F2-class guard for the
 * authoritative DELETE above. Records are dated from their OWN first leg
 * (icIsoDate_), so a stray carry-over leg from D-1 in day-D's source used to
 * put D-1 into the payload's date set -- and the authoritative replace then
 * WIPED all of D-1's inbound_calls rows (no sheet primary; permanent after
 * the ~14-day Call_Legs retention), replacing them with the lone stray
 * fragment. With expectedDateIso set, stray-dated records are DROPPED with a
 * log line (their home date's own import already wrote its complete set --
 * even a plain upsert of a fragment would corrupt that record), so the
 * DELETE can only ever touch the date being imported. Every current caller
 * passes it; omitting it keeps the old trust-the-payload behavior.
 */
// ── R8-N: capture-time queue-name normalization (raw -> QCD-canonical) ──────
//
// The durable fix for the two-queue-name-spaces landmine (known-issues):
// the phone system emits RAW queue names (`A_Q_CSR`) while every dashboard
// map speaks QCD-canonical (`A_Q_CustomerSuccess`). Instead of each consumer
// bridging per-surface, ENTRY_QUEUE/FINAL_QUEUE are translated at capture,
// seeded from the SAME admin-curated Dept Config "Inbound queue aliases"
// column (INV-54 col 10) -- entries may now be either:
//   `A_Q_CSR`                      plain RAW alias (attribution-only, as before)
//   `A_Q_CSR=A_Q_CustomerSuccess`  alias + capture-time translation target
// The `=` right side must be one of the dept's QCD queues (validated at
// save). Only entry_queue/final_queue are translated -- the journey JSON
// keeps the raw phone-system names (faithful leg-by-leg record), and
// num_queues/num_transfers count raw legs as before. Cross-project
// soft-coupling mirrors loadRosterCanonicalNames_ (INV-46): cdr-import
// reads the dashboard-owned sheet best-effort -- any failure yields an
// empty map = capture behaves exactly as pre-normalization. The dashboard's
// union predicates (inboundQueuesForDept_) keep the raw names too, so rows
// captured BEFORE normalization still attribute.
// Shared, per-run read of the dashboard's `Dept Config` sheet (INV-54, the
// INV-46 cross-project soft-coupling pattern). ONE read serves both the
// canonical-name map and the F1 queue-name recognition set; best-effort, so a
// missing/unreadable sheet leaves both empty and the capture behaves exactly
// as it did before either feature. Returns the ACTIVE rows only.
var IC_DEPT_CONFIG_ROWS_MEMO_ = null;

/**
 * Drops every Dept-Config-derived memo so the next call re-reads the sheet.
 * ONE entry point on purpose: the row cache now feeds BOTH the canonical-name
 * map and the F1 queue-name set, so clearing just one of them would serve a
 * stale read from the other. Called at the top of each write run (config can
 * change between runs) and by the unit tests when they swap the fixture.
 */
function icResetConfigMemos_() {
  IC_DEPT_CONFIG_ROWS_MEMO_ = null;
  IC_QUEUE_CANON_MEMO_ = null;
  IC_KNOWN_QUEUE_NAMES_ = null;
  IC_AGENT_CANON_MEMO_ = null;   // PC-1: the roster can change between runs
}

// ── PC-1 (broad-scan 2026-10-01): roster-canonical AGENT names at capture ────
// The per-call tables stored the RAW CDR agent name while every other surface
// keys on the roster name the DQE build canonicalizes to (INV-24) -- so a
// nickname agent ("Roman Robin Paulose" in the feed, "Roman (Robin) Paulose"
// on the roster, the ~90% orphan shape) vanished from the Outbound report's
// dept view and its callbacks read "Unrostered", and Agent Day / the agent
// app matched nothing for them. The writers now run every AGENT name through
// the SAME canonicalizer the build uses (canonicalizeAgentNameWith_ in
// buildDQEHistoricalData.js -- one rule, not a fifth mirror). It rewrites only
// on an alias override or a UNIQUE roster match, so a masked customer name,
// a queue name or an IVR node is left exactly as it was. Best-effort: with no
// roster (or the build file absent) it is the identity. Stored history is
// rewritten by rewritePerCallAgentNames() (editor-run, preview first).
var IC_AGENT_CANON_MEMO_ = null;
function icAgentCanonicalizer_() {
  if (IC_AGENT_CANON_MEMO_) return IC_AGENT_CANON_MEMO_;
  var fn = function (n) { return n; };
  try {
    if (typeof canonicalizeAgentNameWith_ === 'function' && typeof loadRosterCanonicalNames_ === 'function') {
      var ss = SpreadsheetApp.openById(getTargetSsId_());
      var rc = ss ? loadRosterCanonicalNames_(ss) : null;
      icNoteRosterFailure_('inbound / outbound capture', rc, null);   // BRS-3
      if (rc && (Object.keys(rc.canonicalSet || {}).length || Object.keys(rc.aliasMap || {}).length)) {
        fn = function (n) { return n ? canonicalizeAgentNameWith_(rc, n) : n; };
      }
    }
  } catch (e) {
    Logger.log('icAgentCanonicalizer_: roster unavailable, agent names stored as captured: '
      + (e && e.message ? e.message : e));
    icNoteRosterFailure_('inbound / outbound capture', null, e);   // BRS-3
  }
  IC_AGENT_CANON_MEMO_ = fn;
  return fn;
}

// BRS-3 (broad-scan 2026-12-18): the DQE build says so when the roster or the
// alias sheet could not be read (CAP-2, `buildDQE:roster`). The per-call
// writers swallowed the same failure -- raw feed names went into
// inbound_calls / outbound_calls / the Direct tables under a plain success,
// and those agents then matched nothing on the dashboard. This logs ONE
// failure-only `perCall:roster` Pipeline Health row per execution (INV-44),
// whichever writer hits it first. Never throws; the capture still runs.
var IC_ROSTER_FAIL_MEMO_ = false;
function icNoteRosterFailure_(who, rc, err) {
  try {
    var why = err ? 'the roster could not be opened (' + (err && err.message ? err.message : err)
        + ') -- agent names were stored AS RECEIVED, not matched to the roster'
      : (rc && rc.readError) ? 'the DO NOT EDIT! roster could not be read (' + rc.readError
        + ') -- agent names were stored AS RECEIVED, not matched to the roster'
      : (rc && rc.aliasError) ? 'the Agent Alias Overrides sheet could not be read (' + rc.aliasError
        + ') -- alias overrides were NOT applied'
      : null;
    if (!why) return false;
    if (IC_ROSTER_FAIL_MEMO_) return true;
    IC_ROSTER_FAIL_MEMO_ = true;
    if (typeof logPipelineHealthWithFallback_ === 'function') {
      logPipelineHealthWithFallback_(null, {
        step: 'perCall:roster', status: 'failure',
        notes: who + ': ' + why + '. The per-call rows written in this run carry those names; '
          + 're-import the date(s) once the sheet reads again (Operator State #56).',
      });
    }
    return true;
  } catch (e) { return false; }
}
/** PC-1: canonicalize the agent names of one journey (queue legs untouched). Returns #changed. */
function icCanonicalizeJourneyNames_(journey, canon) {
  var changed = 0;
  (journey || []).forEach(function (ev) {
    if (!ev || !ev.name || ev.kind === 'queue') return;
    var c = canon(ev.name);
    if (c && c !== ev.name) { ev.name = String(c).slice(0, IC_JOURNEY_NAME_MAX); changed++; }
  });
  return changed;
}
/** PC-1: canonicalize every agent-name field of built per-call records, in place. */
function icCanonicalizeRecordAgents_(records) {
  var canon = icAgentCanonicalizer_();
  (records || []).forEach(function (r) {
    if (r.firstAgent) r.firstAgent = String(canon(r.firstAgent)).slice(0, IC_JOURNEY_NAME_MAX);
    if (r.originAgent) r.originAgent = String(canon(r.originAgent)).slice(0, IC_JOURNEY_NAME_MAX);
    if (r.agentName) r.agentName = String(canon(r.agentName)).slice(0, IC_JOURNEY_NAME_MAX);
    icCanonicalizeJourneyNames_(r.journey, canon);
  });
  return records;
}

function icDeptConfigActiveRows_() {
  if (IC_DEPT_CONFIG_ROWS_MEMO_) return IC_DEPT_CONFIG_ROWS_MEMO_;
  var out = [];
  try {
    var ssId = (typeof getTargetSsId_ === 'function') ? getTargetSsId_() : null;
    var ss = ssId ? SpreadsheetApp.openById(ssId) : null;
    var sheet = ss ? ss.getSheetByName('Dept Config') : null;
    if (sheet && sheet.getLastRow() >= 2) {
      sheet.getRange(2, 1, sheet.getLastRow() - 1, 10).getValues().forEach(function (r) {
        // Strict truthy Active (the editor writes TRUE/FALSE) -- an
        // unrecognized marker means the row contributes NOTHING, the safe
        // direction for both consumers.
        if (/^(true|yes|1)$/i.test(String(r[5] == null ? '' : r[5]).trim())) out.push(r);
      });
    }
  } catch (e) {
    Logger.log('icDeptConfigActiveRows_ (best-effort): ' + (e && e.message ? e.message : e));
  }
  IC_DEPT_CONFIG_ROWS_MEMO_ = out;
  return out;
}

/**
 * F1. Populates IC_KNOWN_QUEUE_NAMES_ from the Dept Config sheet so a queue
 * whose raw phone-system name doesn't match the A_Q_* / Backup CSR patterns is
 * still recognized as a queue by the capture. Sources BOTH name spaces:
 *   - "QCD Queues" (col 2)            -- the QCD-canonical names
 *   - "Inbound Queue Aliases" (col 10) -- the RAW inbound names, including the
 *     raw side of a `raw=canonical` pair (that pair's whole reason for
 *     existing is that the raw spelling differs)
 * Called once per write run. Additive only -- see icIsQueueName_.
 */
function icLoadConfiguredQueueNames_() {
  var set = {};
  var add = function (v) {
    var t = String(v == null ? '' : v).trim();
    // A digit-only token is an extension, not a queue name (the Dept Config
    // save path rejects those in the alias column for the same reason).
    if (!t || /^\d+$/.test(t)) return;
    set[t.toLowerCase()] = true;
  };
  try {
    icDeptConfigActiveRows_().forEach(function (r) {
      String(r[1] == null ? '' : r[1]).split(',').forEach(add);
      String(r[9] == null ? '' : r[9]).split(',').forEach(function (tok) {
        var t = String(tok).trim();
        var eq = t.indexOf('=');
        add(eq > 0 ? t.slice(0, eq) : t);   // RAW side of a pair, or a plain alias
      });
    });
  } catch (e) {
    Logger.log('icLoadConfiguredQueueNames_ (best-effort, patterns still apply): '
      + (e && e.message ? e.message : e));
  }
  IC_KNOWN_QUEUE_NAMES_ = set;
  var n = Object.keys(set).length;
  if (n) Logger.log('icLoadConfiguredQueueNames_: %s configured queue name(s) recognized.', String(n));
  return set;
}

var IC_QUEUE_CANON_MEMO_ = null;
function icQueueCanonicalMap_() {
  if (IC_QUEUE_CANON_MEMO_) return IC_QUEUE_CANON_MEMO_;
  var map = {};
  try {
    icDeptConfigActiveRows_().forEach(function (r) {
      String(r[9] == null ? '' : r[9]).split(',').forEach(function (tok) {
        var t = String(tok).trim();
        var eq = t.indexOf('=');
        if (eq <= 0 || eq === t.length - 1) return;   // plain alias / malformed
        var raw = t.slice(0, eq).trim();
        var canonical = t.slice(eq + 1).trim();
        if (!raw || !canonical) return;
        var key = raw.toLowerCase();
        if (map[key] && map[key] !== canonical) {
          Logger.log('icQueueCanonicalMap_: raw queue "' + raw + '" mapped to both "'
            + map[key] + '" and "' + canonical + '" -- keeping the first (fix Dept Config).');
          return;
        }
        map[key] = canonical;
      });
    });
  } catch (e) {
    Logger.log('icQueueCanonicalMap_ (best-effort, capture stays raw): '
      + (e && e.message ? e.message : e));
  }
  IC_QUEUE_CANON_MEMO_ = map;
  return map;
}

function icNormalizeQueue_(name, map) {
  if (!name) return name;
  return map[String(name).trim().toLowerCase()] || name;
}

// ST3: the build ledger's workbook for the per-call writers (this file and
// outboundCalls.js), which hold no spreadsheet -- opened once per run.
// recordBuildLedger_ lives in buildDQEHistoricalData.js (both INV-16 copies);
// getTargetSsId_ exists only in cdr-import, which is why this opener is here.
var BUILD_LEDGER_TARGET_SS_MEMO_ = null;
function buildLedgerTargetSs_() {
  try {
    if (!BUILD_LEDGER_TARGET_SS_MEMO_ && typeof getTargetSsId_ === 'function') {
      BUILD_LEDGER_TARGET_SS_MEMO_ = SpreadsheetApp.openById(getTargetSsId_());
    }
  } catch (e) { BUILD_LEDGER_TARGET_SS_MEMO_ = null; }
  return BUILD_LEDGER_TARGET_SS_MEMO_;
}

function writeInboundCallsToNeon(rawRows, opts) {
  var authoritative = !!(opts && opts.authoritative);
  var expectedDateIso = (opts && opts.expectedDateIso) ? String(opts.expectedDateIso) : '';
  try {
    // Fresh config per run (it can change between runs). The queue-name set
    // MUST load BEFORE the builder -- icIsQueueName_ runs inside it (F1).
    icResetConfigMemos_();
    icLoadConfiguredQueueNames_();
    // C-6: count the records the builder produced with NO parseable date --
    // one unparseable INCOMING first leg nulls the whole call's callDate, so
    // a CDR timestamp-format drift would silently shrink a table with no
    // sheet primary. The count travels on the result so the daily import can
    // surface it (the DQE build's F9 unparsedStartCount discipline).
    var unparsedDropped = 0;
    var records = buildInboundCallRecords_(rawRows).filter(function (r) {
      if (r.callDate) return true;
      unparsedDropped++;
      return false;
    });
    if (unparsedDropped) {
      Logger.log('writeInboundCallsToNeon: dropped %s record(s) with no parseable call date '
        + '(unparseable first-leg timestamp?) -- these calls are NOT captured.', unparsedDropped);
    }
    // R8-N: translate the attribution columns to canonical names when the
    // admin has mapped them; everything else (journey, counts) stays raw.
    var canonMap = icQueueCanonicalMap_();
    records.forEach(function (r) {
      r.entryQueue = icNormalizeQueue_(r.entryQueue, canonMap);
      r.finalQueue = icNormalizeQueue_(r.finalQueue, canonMap);
    });
    icCanonicalizeRecordAgents_(records);   // PC-1: roster-canonical agent names
    if (expectedDateIso) {
      var strayCount = 0;
      records = records.filter(function (r) {
        if (r.callDate === expectedDateIso) return true;
        strayCount++;
        return false;
      });
      if (strayCount) {
        Logger.log('writeInboundCallsToNeon: dropped %s stray record(s) dated outside %s '
          + '(carry-over legs; their home date owns them -- P-1 guard).',
          strayCount, expectedDateIso);
      }
    }
    if (!records.length) {
      // F2 (the P-5 rule, applied to a table with no sheet primary): an
      // authoritative run whose SOURCE HAD LEGS but yielded zero inbound calls
      // is a legitimate "this date has none" -- and the date's existing rows
      // must go, or phantoms from an earlier import survive forever (nothing
      // else corrects `inbound_calls`). Previously this returned early, so a
      // date whose legitimate count is zero could never be cleaned.
      //
      // Gated on rawRows being NON-EMPTY: an empty/unreadable source is the one
      // case where deleting would destroy good data, so it keeps the old
      // early-return. expectedDateIso is required too, so the DELETE can only
      // ever touch the date the caller vouched for (the P-1 guard).
      //
      // C-1: ALSO gated on zero strays. "Source had rows but every record it
      // yielded belonged to ANOTHER date" is not evidence this date has no
      // calls -- it is the signature of a mislabeled/wrong-day grid, and
      // deleting on it would wipe the expected date's rows from a table with
      // no sheet primary (recoverable past the Call_Legs retention only by
      // re-importing that date's source CSV -- see backfillInboundCalls). Leave
      // any stale rows in place (recoverable, like the unreachable case) and
      // tell the caller why so it can surface a Pipeline Health row.
      if (authoritative && expectedDateIso && rawRows && rawRows.length) {
        if (strayCount) {
          Logger.log('writeInboundCallsToNeon: REFUSING zero-record cleanup for %s -- the source '
            + 'grid yielded %s record(s), ALL dated elsewhere (wrong-day grid?). Stale rows (if '
            + 'any) left in place.', expectedDateIso, strayCount);
          return { inserted: 0, skipped: 0, allStray: true, strayCount: strayCount };
        }
        if (unparsedDropped) {
          // C-6 (the C-1 sibling): "every record the grid yielded had an
          // unparseable date" is a format-drift signature, not a zero-call
          // day -- deleting on it would wipe the date while the capture is
          // blind. Same refusal semantics as allStray.
          Logger.log('writeInboundCallsToNeon: REFUSING zero-record cleanup for %s -- the source '
            + 'grid yielded %s record(s), ALL with unparseable dates (timestamp format drift?). '
            + 'Stale rows (if any) left in place.', expectedDateIso, unparsedDropped);
          return { inserted: 0, skipped: 0, allUnparsed: true, unparsedDropped: unparsedDropped };
        }
        return icDeleteDateOnly_('inbound_calls', expectedDateIso, 'writeInboundCallsToNeon');
      }
      return { inserted: 0, skipped: 0, unparsedDropped: unparsedDropped };
    }

    var secret = PropertiesService.getScriptProperties().getProperty('HMAC_SECRET');
    if (!secret) {
      // PC-10 (broad-scan 2026-10-01): this used to write NULL caller_hash with
      // NO trace -- every call then reads as anonymous, callback tracking drops
      // to zero tracked and insurer labels vanish (the outbound twin logged).
      // The result carries `hashless` so the :Inbound Pipeline Health row says so.
      Logger.log('writeInboundCallsToNeon: HMAC_SECRET not set — writing with NULL caller_hash '
        + '(callbacks + insurer labels are blind until it is set; rows heal on re-import).');
    }
    // C-9: reset the per-run phone-hash memo at this writer's entry too (the
    // A2 discipline writeCDRRowsToNeon follows) -- a warm instance otherwise
    // hashes through whatever cache state the previous execution left, which
    // serves stale hashes after an HMAC_SECRET rotation until a cold start.
    if (typeof CDR_HMAC_CACHE_ !== 'undefined') CDR_HMAC_CACHE_ = {};
    var conn = getReachableNeonConn_();
    if (!conn) {
      Logger.log('writeInboundCallsToNeon: Neon unreachable — skipping %s records.', records.length);
      return { inserted: 0, skipped: records.length };
    }
    try {
      // P-9 (broad-scan 2026-09-17): the self-upgrade DDL runs in AUTOCOMMIT,
      // BEFORE the write transaction opens. `ADD COLUMN IF NOT EXISTS` takes
      // ACCESS EXCLUSIVE even when the column exists and, inside the
      // transaction, held it to COMMIT -- so with DQE_READ_SOURCE=neon every
      // dashboard read of the table queued behind the whole DELETE + INSERT
      // (and each 15-min deferred drain), and a long read queued the import.
      // Each DDL statement now commits on its own and releases the lock at once.
      var ddl = conn.createStatement();
      ddl.execute(
        'CREATE TABLE IF NOT EXISTS inbound_calls (' +
        'call_date date NOT NULL, call_id text NOT NULL, caller_hash text, ' +
        'dial_in_number text, disposition text, abandon_stage text, ' +
        'abandoned_on_hold boolean, hold_seconds integer, wait_seconds integer, ' +
        'entry_queue text, final_queue text, final_dept text, ' +
        'num_queues integer, num_transfers integer, ' +
        'call_start text, journey text, ' +
        'updated_at timestamptz NOT NULL DEFAULT now(), ' +
        'PRIMARY KEY (call_date, call_id))');
      // Idempotent column adds for tables created before the journey
      // capture (the CREATE above only fires on a fresh database).
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS call_start text');
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS journey text');
      // R5: first person the call rang (dial-in labeling); NULL on
      // pre-extension rows until re-imported/backfilled.
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS first_agent text');
      // Round-16: internal-origin queue calls (journey-only; every dashboard
      // metric query excludes is_internal=TRUE rows).
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS is_internal boolean');
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS related_call_id text');
      // Who PLACED an internal-origin call (employee name + raw CDR org label).
      // NULL on every externally-originated row and on pre-extension rows until
      // re-imported / backfilled.
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS origin_agent text');
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS origin_dept text');
      // Which TABLE related_call_id points at. NULL means 'inbound' -- every
      // row written before Step 4 linked an inbound call, so the read side
      // must COALESCE rather than treat NULL as unknown.
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS related_call_kind text');
      // FO-1: the first person's ring length (icFirstRingSec_). NULL on rows
      // captured before it, which the reader keeps in the rate.
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS first_ring_seconds integer');
      ddl.close();
      conn.setAutoCommit(false);   // P-9: the transaction opens AFTER the DDL

      // L2: authoritative per-date replace. Delete the payload's distinct dates
      // first (same txn -> atomic with the upsert below; a throw rolls back
      // both, so a timeout can't leave a date half-cleared). Date strings are
      // 'YYYY-MM-DD' from buildInboundCallRecords_ and escaped via icSqlStr_
      // (same as the insert's `::date` binds), so this is injection-safe.
      if (authoritative) {
        var dateSet = {};
        records.forEach(function (r) { if (r.callDate) dateSet[r.callDate] = true; });
        var authDates = Object.keys(dateSet);
        if (authDates.length) {
          var delStmt = conn.createStatement();
          delStmt.execute('DELETE FROM inbound_calls WHERE call_date IN ('
            + authDates.map(function (d) { return icSqlStr_(d) + '::date'; }).join(',') + ')');
          delStmt.close();
        }
      }

      var cols = 'call_date, call_id, caller_hash, dial_in_number, disposition, ' +
        'abandon_stage, abandoned_on_hold, hold_seconds, wait_seconds, entry_queue, ' +
        'final_queue, final_dept, num_queues, num_transfers, call_start, journey, first_agent, is_internal, related_call_id, origin_agent, origin_dept, related_call_kind, first_ring_seconds';
      var onConflict = ' ON CONFLICT (call_date, call_id) DO UPDATE SET ' +
        'caller_hash=EXCLUDED.caller_hash, dial_in_number=EXCLUDED.dial_in_number, ' +
        'disposition=EXCLUDED.disposition, abandon_stage=EXCLUDED.abandon_stage, ' +
        'abandoned_on_hold=EXCLUDED.abandoned_on_hold, hold_seconds=EXCLUDED.hold_seconds, ' +
        'wait_seconds=EXCLUDED.wait_seconds, entry_queue=EXCLUDED.entry_queue, ' +
        'final_queue=EXCLUDED.final_queue, final_dept=EXCLUDED.final_dept, ' +
        'num_queues=EXCLUDED.num_queues, num_transfers=EXCLUDED.num_transfers, ' +
        'call_start=EXCLUDED.call_start, journey=EXCLUDED.journey, ' +
        'first_agent=EXCLUDED.first_agent, is_internal=EXCLUDED.is_internal, related_call_id=EXCLUDED.related_call_id, origin_agent=EXCLUDED.origin_agent, origin_dept=EXCLUDED.origin_dept, related_call_kind=EXCLUDED.related_call_kind, first_ring_seconds=EXCLUDED.first_ring_seconds, updated_at=now()';

      // INLINE multi-row upsert (no bound params) -- removes ~16 JDBC
      // bind-bridge calls PER ROW (the dominant cost; ~40ms each in Apps
      // Script). caller_hash is hex, dates/ints/bools are safe, and the
      // free-text fields (incl. the journey JSON string) are escaped via
      // icSqlStr_, so inlining is injection-safe. Chunking is SIZE-AWARE
      // (icChunkTuplesByChars_): journey rows vary ~0.2-6KB each, so a
      // fixed row count either wastes round-trips or -- as the 2026-06-08
      // import proved when a heavy-journey chunk threw "Argument too
      // large: sql" -- overruns Apps Script's JDBC statement-size cap.
      var tBuild = Date.now();
      var tuples = records.map(function (r) {
        var hash = (secret && r.callerNumber) ? cdrHashPhone_(r.callerNumber, secret) : null;
        return '(' + icSqlStr_(r.callDate) + '::date,' + icSqlStr_(r.callId) + ',' + icSqlHash_(hash)
          + ',' + icSqlStr_(r.dialIn) + ',' + icSqlStr_(r.disposition) + ',' + icSqlStr_(r.abandonStage)
          + ',' + (r.abandonedOnHold ? 'TRUE' : 'FALSE') + ',' + icSqlInt_(r.holdSeconds)
          + ',' + icSqlInt_(r.waitSeconds) + ',' + icSqlStr_(r.entryQueue) + ',' + icSqlStr_(r.finalQueue)
          + ',' + icSqlStr_(r.finalDept) + ',' + icSqlInt_(r.numQueues) + ',' + icSqlInt_(r.numTransfers)
          + ',' + icSqlStr_(r.callStart)
          + ',' + icSqlStr_(r.journey && r.journey.length ? JSON.stringify(r.journey) : null)
          + ',' + icSqlStr_(r.firstAgent) + ',' + (r.isInternal ? 'TRUE' : 'FALSE') + ',' + icSqlStr_(r.relatedCallId)
          + ',' + icSqlStr_(r.originAgent) + ',' + icSqlStr_(r.originDept)
          + ',' + icSqlStr_(r.relatedCallKind) + ',' + icSqlInt_(r.firstRingSec) + ')';
      });
      var buildMs = Date.now() - tBuild;

      var tInsert = Date.now();
      var stmt = conn.createStatement();
      var batches = icChunkTuplesByChars_(tuples, IC_SQL_CHUNK_BUDGET_CHARS);
      for (var bi = 0; bi < batches.length; bi++) {
        stmt.execute('INSERT INTO inbound_calls (' + cols + ') VALUES '
          + batches[bi].join(',') + onConflict);
      }
      var chunks = batches.length;
      stmt.close();
      conn.commit();
      var insertMs = Date.now() - tInsert;
      Logger.log('writeInboundCallsToNeon: wrote ' + records.length + ' inbound-call records | '
        + 'build ' + buildMs + 'ms | insert ' + insertMs + 'ms (' + chunks + ' chunks).');
      // ST3: the date's per-call rows were rebuilt under this code's rules
      // (one date per authoritative call; a run spanning dates records none).
      if (typeof recordBuildLedger_ === 'function') {
        var ledgerIso = expectedDateIso;
        if (!ledgerIso) {
          var ledgerDates = {};
          records.forEach(function (r) { ledgerDates[String(r.callDate)] = true; });
          var ledgerKeys = Object.keys(ledgerDates);
          if (ledgerKeys.length === 1) ledgerIso = ledgerKeys[0];
        }
        if (ledgerIso) recordBuildLedger_(buildLedgerTargetSs_(), ledgerIso, 'Inbound', records.length);
      }
      return { inserted: records.length, skipped: 0, unparsedDropped: unparsedDropped, hashless: !secret };
    } catch (e) {
      try { conn.rollback(); } catch (re) {}
      throw e;
    } finally {
      try { conn.close(); } catch (ce) {}
    }
  } catch (e) {
    Logger.log('writeInboundCallsToNeon failed (best-effort): ' + (e && e.message ? e.message : e));
    return { inserted: 0, skipped: 0, error: true, errorMessage: icWriterErrorReason_(e) };
  }
}

// ---- Historical backfill (editor-run) ----------------------------------------

// Per-invocation wall-clock budget before pausing. Dates already mirrored
// are skipped on the next run (date-level skip is safe: each date's write
// is one transaction -- single commit in writeInboundCallsToNeon -- so a
// timeout can't leave a half-written date behind). 15 min mirrors the
// bulk-rebuild budget, leaving margin under the 30-min execution ceiling.
// ── BF-1: backfill inbound_calls.first_ring_seconds from the STORED journey ──
// FO-1 captures the first person's ring at import (icFirstRingSec_); rows
// captured before that read NULL, which the direct-line figures keep in the
// rate as "ring unknown". Past the ~14-day Call_Legs window the legs are gone,
// but the journey still holds each leg's length (`secs` = stop - start), and
// for an UNANSWERED leg that is exactly what icFirstRingSec_ computes. So for
// the only rows the misdial filter reads -- an external, missed or abandoned
// call that rang a person first (no entry queue, first_agent set) -- the ring
// is the `secs` of the FIRST journey leg naming the line owner. PC-1's rewrite
// put journey agent names in roster spelling; the match also runs the
// capture's own canonicalizer (icAgentCanonicalizer_), so a journey PC-1 has
// not reached still matches. Rows it cannot decide stay NULL (unknown, kept in
// the rate): no journey, no leg naming the line owner, that leg answered, or
// no length on it.
//
// Run PREVIEW first. Back up Neon (dashboard: Admin -> Health -> Back up now)
// before APPLY. Idempotent: it only writes rows still NULL, so a run cut
// short by the time budget simply continues when run again. Afterwards,
// re-export the Inbound Calls tab (cdr-report exportInboundCalls, Operator
// State #49) so the sheet copy carries the backfilled values too.
var BF_RING_CHUNK_DAYS_ = 31;
// The dashboard's misdial line (OutboundReport.gs OUTBOUND_BRIEF_RING_SEC_),
// used here for the LOG only -- the dashboard applies its own at read time.
var BF_RING_MISDIAL_SEC_ = 8;
var BF_RING_QUERY_TIMEOUT_S_ = 30;   // NTQ-2: the platform maximum

/** EDITOR-RUN, read-only: what backfillFirstRingFromJourney() WOULD write. */
function previewFirstRingBackfill() { return firstRingBackfill_(false); }
/** EDITOR-RUN: write the derived ring on NULL rows (preview + Neon backup first). */
function backfillFirstRingFromJourney() { return firstRingBackfill_(true); }

/**
 * PURE. The ring length of the first journey leg naming `firstAgent`, or null.
 * `events` are the call's non-queue journey events in order ({ n: name,
 * k: kind, s: secs }); `canon` is the capture's agent canonicalizer.
 */
function icFirstRingFromJourney_(events, firstAgent, canon) {
  var who = String(firstAgent == null ? '' : firstAgent).trim();
  if (!who) return null;
  for (var i = 0; i < (events || []).length; i++) {
    var e = events[i] || {};
    var name = String(e.n == null ? '' : e.n).trim();
    if (!name) continue;
    var c = canon ? canon(name) : name;
    if (name.slice(0, IC_JOURNEY_NAME_MAX) !== who
        && String(c == null ? '' : c).slice(0, IC_JOURNEY_NAME_MAX) !== who) continue;
    // The line owner's leg. On a missed / abandoned call it is unanswered,
    // and its length IS the ring; an answered leg's length includes talk.
    if (e.k === 'answer') return null;
    var secs = e.s == null || String(e.s).trim() === '' ? NaN : Number(e.s);
    return isFinite(secs) && secs >= 0 ? Math.round(secs) : null;
  }
  return null;
}

/** PURE. 'YYYY-MM-DD' + n days (UTC). */
function bfIsoAddDays_(iso, n) {
  var d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)));
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function firstRingBackfill_(apply) {
  var label = apply ? 'backfillFirstRingFromJourney' : 'previewFirstRingBackfill';
  IC_AGENT_CANON_MEMO_ = null;
  var canon = icAgentCanonicalizer_();
  var conn = getReachableNeonConn_();
  if (!conn) throw new Error(label + ': Neon unreachable (NEON_* Script Properties set?).');
  var t0 = Date.now(), budget = icBackfillTimeLimitMs_();
  var out = { apply: !!apply, candidates: 0, derived: 0, written: 0, misdials: 0,
              undecided: 0, bytes: 0, chunks: [], stoppedAtBudget: false, range: null };
  var popRest = " AND c.disposition IN ('missed', 'abandoned') "
    + 'AND COALESCE(c.is_internal, FALSE) = FALSE '
    + "AND COALESCE(trim(c.entry_queue), '') = '' AND COALESCE(trim(c.first_agent), '') <> '' "
    + "AND c.journey IS NOT NULL AND c.journey <> ''";
  var pop = 'c.first_ring_seconds IS NULL' + popRest;
  var query = function (sql) {
    var st = conn.createStatement();
    try { st.setQueryTimeout(BF_RING_QUERY_TIMEOUT_S_); } catch (e) { /* best-effort */ }
    var rs = st.executeQuery(sql);
    var v = rs.next() ? rs.getString(1) : null;
    rs.close(); st.close();
    if (v && typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(v.length, 'backfill:ring');   // EG-1
    return v;
  };
  try {
    conn.setAutoCommit(true);   // each chunk's UPDATE stands alone: an interrupted run keeps what it did
    // The column may not exist yet if this runs before a capture added it.
    // PIPE-14 (broad-scan 2026-10-12): only APPLY adds it. An ALTER TABLE
    // takes an ACCESS EXCLUSIVE lock on inbound_calls (every dashboard read
    // and the daily capture queue behind it), so the "read-only" preview
    // must not run one. A preview with no column yet asks the catalog and
    // treats every row as NULL -- which is exactly what apply would see
    // right after adding it.
    if (apply) {
      var ddl = conn.createStatement();
      ddl.execute('ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS first_ring_seconds integer');
      ddl.close();
    } else if (!(Number(query("SELECT count(*)::text FROM information_schema.columns "
        + "WHERE table_name = 'inbound_calls' AND column_name = 'first_ring_seconds'")) > 0)) {
      out.columnMissing = true;
      pop = 'TRUE' + popRest;
      Logger.log(label + ': inbound_calls has no first_ring_seconds column yet -- every row counts as NULL. '
        + 'The apply run (or the next capture) adds it.');
    }
    var span = JSON.parse(query("SELECT json_build_array(min(c.call_date)::text, max(c.call_date)::text)::text "
      + 'FROM inbound_calls c WHERE ' + pop) || '[null,null]');
    if (!span[0]) {
      Logger.log(label + ': nothing to do -- no NULL first_ring_seconds on a direct-line missed/abandoned call with a journey.');
      return out;
    }
    out.range = { from: span[0], to: span[1] };
    for (var from = span[0]; from <= span[1]; ) {
      if (Date.now() - t0 > budget) { out.stoppedAtBudget = true; break; }
      var to = bfIsoAddDays_(from, BF_RING_CHUNK_DAYS_ - 1);
      if (to > span[1]) to = span[1];
      // Only the non-queue events' name / kind / secs leave the database --
      // never the caller hash or the masked external names' neighbours.
      var json = query("SELECT COALESCE(json_agg(json_build_array(c.call_date::text, c.call_id, c.first_agent, "
        + "(SELECT COALESCE(json_agg(json_build_object('n', x.e->>'name', 'k', x.e->>'kind', 's', x.e->>'secs') "
        +   "ORDER BY x.ord), '[]') FROM jsonb_array_elements(c.journey::jsonb) WITH ORDINALITY AS x(e, ord) "
        +   "WHERE COALESCE(x.e->>'kind', '') <> 'queue'))), '[]')::text "
        + 'FROM inbound_calls c WHERE ' + pop
        + " AND c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date") || '[]';
      out.bytes += json.length;
      var rows = JSON.parse(json);
      var tuples = [], chunk = { from: from, to: to, candidates: rows.length, derived: 0, misdials: 0, written: 0 };
      rows.forEach(function (r) {
        var ring = icFirstRingFromJourney_(r[3], r[2], canon);
        if (ring == null) { out.undecided++; return; }
        chunk.derived++;
        if (ring < BF_RING_MISDIAL_SEC_) chunk.misdials++;
        tuples.push('(' + icSqlStr_(r[0]) + '::date,' + icSqlStr_(r[1]) + ',' + icSqlInt_(ring) + ')');
      });
      if (apply && tuples.length) {
        var batches = icChunkTuplesByChars_(tuples, IC_SQL_CHUNK_BUDGET_CHARS);
        for (var b = 0; b < batches.length; b++) {
          var up = conn.createStatement();
          try { up.setQueryTimeout(BF_RING_QUERY_TIMEOUT_S_); } catch (e) { /* best-effort */ }
          // TOOL-1 (broad-scan 2026-10-12): bump updated_at so the cdr-report
          // 'Inbound Calls' export re-reads these dates (its changed-date refresh).
          chunk.written += up.executeUpdate('UPDATE inbound_calls c SET first_ring_seconds = v.r, updated_at = now() '
            + 'FROM (VALUES ' + batches[b].join(',') + ') AS v(d, id, r) '
            + 'WHERE c.call_date = v.d AND c.call_id = v.id AND c.first_ring_seconds IS NULL');
          up.close();
        }
      }
      out.candidates += chunk.candidates; out.derived += chunk.derived;
      out.misdials += chunk.misdials; out.written += chunk.written;
      out.chunks.push(chunk);
      from = bfIsoAddDays_(to, 1);
    }
  } finally {
    try { conn.close(); } catch (ce) {}
  }
  Logger.log(label + ': ' + out.candidates + ' direct-line missed/abandoned call(s) with no ring length'
    + (out.range ? ' (' + out.range.from + '..' + out.range.to + ')' : '') + '; derived ' + out.derived
    + ' from the journey (' + out.misdials + ' under ' + BF_RING_MISDIAL_SEC_ + ' s = misdials on the dashboard), '
    + out.undecided + ' left unknown; ' + (apply ? 'wrote ' + out.written : 'would write ' + out.derived)
    + '. Read ' + Math.round(out.bytes / 1024) + ' KB from Neon.'
    + (out.stoppedAtBudget ? ' STOPPED at the time budget -- run it again to continue.' : ''));
  out.chunks.forEach(function (c) {
    Logger.log('  ' + c.from + '..' + c.to + ': ' + c.candidates + ' candidate(s), ' + c.derived + ' derived ('
      + c.misdials + ' misdial)' + (apply ? ', ' + c.written + ' written' : ''));
  });
  return out;
}

var IC_BACKFILL_TIME_LIMIT_MS = 15 * 60 * 1000;
// P-3 (broad-scan 2026-09-17): overridable via the `IC_BACKFILL_TIME_LIMIT_MS`
// Script Property (cdr-import) so the budget can be aligned to the MEASURED
// execution ceiling (execCeilingProbe.js) without a redeploy. Bounded like
// the bulk budget (1-40 min).
function icBackfillTimeLimitMs_() {
  var raw = null;
  try { raw = PropertiesService.getScriptProperties().getProperty('IC_BACKFILL_TIME_LIMIT_MS'); } catch (e) {}
  var n = parseInt(raw, 10);
  if (!isFinite(n) || n <= 0) return IC_BACKFILL_TIME_LIMIT_MS;
  return Math.min(Math.max(n, 60000), 40 * 60000);
}

/**
 * EDITOR-RUN. Backfills Neon's `inbound_calls` from the per-day
 * `Call_Legs_YYYY-MM-DD` sheets still present in THIS (source)
 * spreadsheet. The daily integrated path only captures inbound calls
 * going forward; this fills in history for dates imported before the
 * inbound capture shipped (or after an outage).
 *
 * Behavior:
 *   - No args: processes EVERY Call_Legs_* sheet, oldest first.
 *   - Optional fromIso / toIso ('YYYY-MM-DD') bound the date range.
 *   - Dates already present in `inbound_calls` are SKIPPED (one
 *     json_agg'd SELECT DISTINCT up front -- per-row JDBC iteration is
 *     ~0.5s/row, so the result is fetched as a single string). Pass
 *     force=true to re-process them (idempotent via ON CONFLICT
 *     DO UPDATE, so a force re-run refreshes rather than duplicates).
 *   - Time-budgeted (IC_BACKFILL_TIME_LIMIT_MS): on hitting the budget
 *     it logs progress and returns; just run it again -- completed
 *     dates are skipped, so each run resumes where the last stopped.
 *   - Stops early if Neon reports unreachable for a date (no point
 *     hammering a suspended instance; re-run later).
 *   - Best-effort Pipeline Health summary row (step 'inboundBackfill')
 *     per run via logPipelineHealthWithFallback_ (autoImport.js, same
 *     project), so the run is visible in the dashboard's Alerts modal.
 *
 * Coverage note: this can only backfill dates whose Call_Legs_* sheet
 * still exists. A date pruned by DeleteOldSheets is gone from the
 * SPREADSHEET, which is not the same as gone: `importBulkCSVsFromDrive`
 * (editor-run -- its CDR Tools menu item is commented out pending Drive
 * permissions, so it is NOT a one-click path) recreates the
 * `Call_Legs_YYYY-MM-DD` sheet from the source CSV archive in Drive, and this
 * backfill then covers it. So the real recovery horizon is
 * the CSV archive's retention, not the 14-day sheet prune -- and if no such
 * archive exists, the pruned dates ARE unrecoverable. Restore in small
 * batches; a wide window recreated at once can approach the workbook's
 * 10M-cell ceiling.
 */
/**
 * Editor-run FORCE variant (the Run picker can't pass arguments). Use for
 * the IMP-1 heal: dates mirrored BEFORE the Backup-CSR queue fix are in
 * `inbound_calls` already, so the plain run skips them as "already
 * mirrored" -- force re-derives every surviving Call_Legs_* date and
 * ON CONFLICT DO UPDATE rewrites the mis-classified rows (abandon_stage
 * 'ivr' -> 'queue', entry/final queue populated). Idempotent; safe to
 * re-run until the log says "complete".
 */
function backfillInboundCallsForce() {
  return backfillInboundCalls(null, null, true);
}

function backfillInboundCalls(fromIso, toIso, force) {
  var startMs = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // Enumerate Call_Legs_* sheets in range, oldest first.
  var candidates = [];
  ss.getSheets().forEach(function (s) {
    var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
    if (!m) return;
    var iso = m[1];
    if (fromIso && iso < fromIso) return;
    if (toIso && iso > toIso) return;
    candidates.push({ iso: iso, sheet: s });
  });
  candidates.sort(function (a, b) { return a.iso < b.iso ? -1 : 1; });
  if (!candidates.length) {
    Logger.log('backfillInboundCalls: no Call_Legs_* sheets found'
      + (fromIso || toIso ? ' in range ' + (fromIso || '...') + '..' + (toIso || '...') : '') + '.');
    // F1: return a status object (was a bare `return;` -> undefined) so callers
    // -- notably NeonMirror.js::mirrorInboundForDate_ -- can distinguish
    // "nothing to mirror" from "Neon unreachable" and report a real row count.
    return { inserted: 0, processed: 0, skippedDone: 0, skippedEmpty: 0,
             failures: 0, unreachable: false, stoppedEarly: null,
             sheetsFound: 0 };   // IMP-11: lets the deferred mirror detect a pruned source
  }

  // Dates already mirrored (skipped unless force). Missing table /
  // unreachable Neon -> empty set; the per-date writer creates the
  // table and handles unreachability itself.
  var doneDates = force ? {} : icFetchMirroredDates_();
  // PIPE-15 (broad-scan 2026-10-12): without HMAC_SECRET the writer stores a
  // NULL caller_hash, and a FORCE run's authoritative replace would put that
  // NULL over the good hashes an already-mirrored date holds -- callbacks,
  // repeat-caller tracking and insurer labels go blind for those dates, and
  // past the ~14-day Call_Legs window nothing can re-derive them. So a force
  // run with no secret REFUSES each already-mirrored date (a FAILED entry,
  // which keeps a deferred-mirror date queued and loud) and still writes a
  // date Neon has never seen, exactly as the PC-10 daily path does.
  // BRS-4 (broad-scan 2026-12-18): the guard's own read can fail, and "could not
  // check" used to read as "nothing is mirrored" -- so the refusal vanished
  // exactly when it could not be proven safe. Now an unreachable Neon stops
  // the run as unreachable, and a failed read refuses every date.
  var hashlessGuard = {}, hashlessUnknown = null;
  if (force && !PropertiesService.getScriptProperties().getProperty('HMAC_SECRET')) {
    var mirroredNow = icFetchMirroredDates_(true);
    if (mirroredNow === false) hashlessUnknown = 'unreachable';
    else if (!mirroredNow) hashlessUnknown = 'error';
    else hashlessGuard = mirroredNow;
    Logger.log('backfillInboundCalls: HMAC_SECRET not set -- force will NOT rewrite already-mirrored dates '
      + '(their stored caller hashes would become NULL). Set HMAC_SECRET (Operator State #17) and re-run.');
  }

  var processed = 0, skippedDone = 0, skippedEmpty = 0, totalRecords = 0;
  var failures = [];
  // F8 (broad-scan 2026-10-14): dates WRITTEN without phone hashes (no
  // HMAC_SECRET). PC-10 made that a failure on the inline daily path only, so
  // every path that drains through here -- the deferred mirror, the PIPE-7
  // catch-up, an editor run -- logged a plain success while callbacks and
  // insurer labels went blind for those dates.
  var hashlessDates = [];
  var stoppedEarly = null;
  var unreachable = false;   // F1: set when a per-date write reports Neon unreachable

  var budgetMs = icBackfillTimeLimitMs_();
  for (var i = 0; i < candidates.length; i++) {
    if (Date.now() - startMs > budgetMs) {
      stoppedEarly = 'time budget reached at ' + candidates[i].iso
        + ' (' + (candidates.length - i) + ' sheets left) — run again to continue';
      break;
    }
    var c = candidates[i];
    if (doneDates[c.iso]) { skippedDone++; continue; }
    if (hashlessUnknown === 'unreachable') {   // BRS-4
      unreachable = true;
      stoppedEarly = 'Neon unreachable at ' + c.iso + ' — re-run once Neon is up';
      break;
    }
    if (hashlessUnknown) {   // BRS-4
      failures.push(c.iso + ' (refused without HMAC_SECRET: could not check whether it is already mirrored)');
      continue;
    }
    if (hashlessGuard[c.iso]) {   // PIPE-15
      failures.push(c.iso + ' (already mirrored; refused without HMAC_SECRET -- it would NULL the stored caller hashes)');
      continue;
    }

    try {
      var legs = c.sheet.getDataRange().getDisplayValues();
      legs.shift();   // header row
      if (!legs.length) { skippedEmpty++; continue; }
      // L2: one Call_Legs_<iso> sheet is the COMPLETE set for that date, so
      // authoritative replace is safe (and matches the daily inline path +
      // the deferred mirror, which drains through here). A force re-run
      // refreshes cleanly; a non-force fill only writes NEW dates (the DELETE
      // is a no-op there).
      // P-1: pin the write to this sheet's own date -- a carry-over leg from
      // the previous day inside Call_Legs_<iso> must not delete that day.
      var res = writeInboundCallsToNeon(legs, { authoritative: true, expectedDateIso: c.iso });
      if (res && res.error) {
        failures.push(c.iso + (res.errorMessage ? ' (' + res.errorMessage + ')' : ''));   // NR-1
      } else if (res && (res.allStray || res.allUnparsed)) {
        // C-1/C-6: the sheet's contents are ALL dated outside its own
        // name-derived date (mislabeled sheet) or ALL unparseable (format
        // drift). The writer refused the cleanup; record it as a failure,
        // not a processed date.
        failures.push(c.iso + (res.allStray
          ? ' (all ' + res.strayCount + ' record(s) dated outside the sheet\'s date)'
          : ' (all ' + res.unparsedDropped + ' record(s) with unparseable dates)'));
      } else if (res && ((res.skipped && !res.inserted) || res.unreachable)) {
        // Neon unreachable for this date -- abort the run; re-run later.
        // `res.unreachable` also covers the F2 zero-record cleanup arm, which
        // carries no `skipped` count but still needs the date retried.
        unreachable = true;   // F1: signal the caller so the date stays queued
        stoppedEarly = 'Neon unreachable at ' + c.iso + ' — re-run once Neon is up';
        break;
      } else {
        processed++;
        totalRecords += (res && res.inserted) || 0;
        if (res && res.hashless) hashlessDates.push(c.iso);   // F8
      }
    } catch (e) {
      failures.push(c.iso + ' (' + ((e && e.message) ? e.message : e) + ')');
    }
  }

  var summary = 'backfillInboundCalls: ' + processed + ' date(s) written ('
    + totalRecords + ' records), ' + skippedDone + ' already mirrored, '
    + skippedEmpty + ' empty'
    + (hashlessDates.length ? ', WRITTEN WITHOUT phone hashes: ' + hashlessDates.join(', ')
       + ' (HMAC_SECRET is not set in cdr-import -- callbacks and insurer labels are blind; set it, Operator State #17, then re-run with force)' : '')
    + (failures.length ? ', FAILED: ' + failures.join(', ') : '')
    + (stoppedEarly ? ' | STOPPED: ' + stoppedEarly : ' | complete')
    + ' | ' + Math.round((Date.now() - startMs) / 1000) + 's';
  Logger.log(summary);

  // Best-effort run telemetry (Pipeline Health lives in the target SS).
  try {
    if (typeof logPipelineHealthWithFallback_ === 'function') {
      logPipelineHealthWithFallback_(null, {
        step:       'inboundBackfill',
        // CAP-5 (broad-scan 2026-11-09): a run that STOPPED because Neon was
        // unreachable wrote nothing for the dates it was asked for -- it logged
        // `success` with "STOPPED: Neon unreachable" in the note, which the Health
        // page reads as green (the note is not parsed). A time-budget stop stays
        // a success: it made progress and says where to resume.
        status:     (failures.length || hashlessDates.length || unreachable) ? 'failure' : 'success',   // F8
        rows:       totalRecords,
        durationMs: Date.now() - startMs,
        notes:      summary.slice('backfillInboundCalls: '.length, 500),
      });
    }
  } catch (logErr) { /* best-effort */ }

  // F1: structured outcome for programmatic callers (mirrorInboundForDate_).
  // `inserted` = records written this run; `unreachable` = Neon was down for a
  // date (caller should keep it queued); `failures` = count of hard per-date
  // write errors. Editor-run callers ignore the return and read the log.
  return {
    inserted:    totalRecords,
    processed:   processed,
    skippedDone: skippedDone,
    skippedEmpty: skippedEmpty,
    failures:    failures.length,
    unreachable: unreachable,
    stoppedEarly: stoppedEarly,
    sheetsFound: candidates.length,   // IMP-11
    hashless:    hashlessDates.length,   // F8: dates written without phone hashes
  };
}

/**
 * Distinct call_date values already in `inbound_calls`, as { iso: true }.
 * One json_agg'd query + one getString (per-row JDBC is ~0.5s/row).
 * Best-effort: missing table / unreachable Neon / any error -> {} so the
 * backfill simply attempts every date (idempotent either way).
 */
/**
 * The dates inbound_calls already holds. By default a read that cannot be made
 * reads as "none" (the per-date writer copes). With `strict` (BRS-4, broad-scan
 * 2026-12-18) it says so instead: `false` = Neon unreachable, `null` = the read
 * failed -- the no-secret guard must not take "could not check" for "not
 * mirrored" and let a force run put NULL over stored caller hashes. A table
 * that does not exist yet holds no dates in either mode.
 */
function icFetchMirroredDates_(strict) {
  return icMirroredDatesOf_('inbound_calls', 'backfill:inbound-dates', strict, 'icFetchMirroredDates_');
}
function icMirroredDatesOf_(table, egressLabel, strict, who) {
  var out = {};
  var conn = null;
  try {
    conn = getReachableNeonConn_();
    if (!conn) return strict ? false : out;
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery(
      "SELECT COALESCE(json_agg(DISTINCT call_date::text), '[]')::text AS j FROM " + table);
    var json = rs.next() ? rs.getString('j') : '[]';
    rs.close(); stmt.close();
    if (json && typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(json.length, egressLabel);   // EG-1
    JSON.parse(json || '[]').forEach(function (d) { out[String(d)] = true; });
  } catch (e) {
    var msg = String(e && e.message ? e.message : e);
    var noTable = /does not exist/i.test(msg);
    Logger.log(who + ': ' + msg + (strict && !noTable
      ? ' — could not tell which dates are mirrored.' : ' — treating no dates as mirrored.'));
    if (strict && !noTable) return null;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
  return out;
}

/**
 * READ-ONLY diagnostic -- NOT wired into any pipeline. Replays the (fragile)
 * "cross-reference an internal queue-abandon to the agent's concurrent inbound
 * call" idea against a Call_Legs_<iso> sheet and LOGS what path it WOULD build,
 * plus a unique/ambiguous/miss tally, so the accuracy can be judged before
 * anyone commits the real capture change. Writes nothing; safe to delete.
 *
 * CDR Import editor: previewInternalTransferPaths('2026-07-21')
 * (no arg -> the most recent Call_Legs_* sheet). Only dates whose Call_Legs
 * sheet still exists (~14-day retention) can be analyzed.
 */
function previewInternalTransferPaths(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = null, iso = dateIso || '';
  if (dateIso) {
    sheet = ss.getSheetByName('Call_Legs_' + dateIso);
  } else {
    ss.getSheets().forEach(function (s) {
      var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
      if (m && m[1] > iso) { iso = m[1]; sheet = s; }
    });
  }
  if (!sheet) { Logger.log('previewInternalTransferPaths: no Call_Legs sheet for ' + (dateIso || '(latest)') + '.'); return; }

  var legs = sheet.getDataRange().getDisplayValues();
  legs.shift();   // header row

  // Group legs by ROOT (Parent Call ID if present, else own) -- same as buildInboundCallRecords_.
  var groups = {};
  legs.forEach(function (r) {
    var own = String(r[IC_COL.CALL_ID] || '').trim();
    if (!own) return;
    var parent = String(r[IC_COL.PARENT_CALL_ID] || '').trim();
    var root = (parent && parent.toUpperCase() !== 'N/A') ? parent : own;
    (groups[root] = groups[root] || []).push(r);
  });

  var isIncoming = function (l) { return String(l[IC_COL.DIRECTION] || '').trim() === 'Incoming'; };

  // Index answered agent legs on CAPTURED (has-Incoming) inbound calls, for the
  // cross-ref: ext -> when that agent was on a call + which call it was. Two
  // tiers so the deeper diagnostic can tell an ironclad recoverable from a
  // guess: `agentBusy` = the current signal (Answered AND Talk>0);
  // `agentBusyZero` = Answered but Talk=0 (an immediate transfer where the
  // metric never registered talk) -- same ext-identity + overlap signal, only
  // the duration is missing, so a UNIQUE Talk=0 match is still ironclad.
  var agentBusy = [];
  var agentBusyZero = [];
  var extEverAnswered = {};   // ext -> true: answered a captured inbound at all (any talk)
  Object.keys(groups).forEach(function (root) {
    var g = groups[root];
    if (!g.some(isIncoming)) return;                         // not a captured inbound call
    var entry = '', caller = '';
    g.forEach(function (l) {
      if (!entry && icIsQueueName_(l[IC_COL.CALLEE_NAME])) entry = String(l[IC_COL.CALLEE_NAME]).trim();
      // P-6 (broad-scan 2026-09-17): the caller's CNAM is reduced to INITIALS
      // (the IMP-12 rule) BEFORE it can reach a log line -- this preview wrote
      // a patient-shaped name to Cloud Logging per match; its sibling
      // previewInternalTransferChains already masked the same field.
      if (!caller && icExternalNumber_(l[IC_COL.CALLER])) {
        var cn = String(l[IC_COL.CALLER_NAME] || '').trim();
        caller = cn ? ((typeof cdrMaskExternalName_ === 'function' ? cdrMaskExternalName_(cn) : null) || '(external caller)') : '';
      }
    });
    g.forEach(function (l) {
      if (String(l[IC_COL.ANSWERED] || '').trim() !== 'Answered') return;
      var who = icAnswerLegAgent_(l);                        // S2C-1: the capture's own rule
      var ext = who ? who.ext : '';                          // the agent's extension
      var s = icParseTs_(l[IC_COL.CONNECTED]), e = icParseTs_(l[IC_COL.STOP]);
      if (!ext || isNaN(s) || isNaN(e)) return;
      var rec = { callId: root, ext: ext, startMs: s, endMs: e, entry: entry, caller: caller };
      extEverAnswered[ext] = true;
      if (icTimeToSec_(l[IC_COL.TALK]) > 0) agentBusy.push(rec);
      else agentBusyZero.push(rec);
    });
  });

  var inWindow = function (a, tMs) {
    return !isNaN(tMs) && tMs >= a.startMs - 5000 && tMs <= a.endMs + 5000;
  };
  // Smallest distance (sec) from tMs to the nearest [start,end] window of `ext`
  // in `pool` -- 0 when inside. Quantifies a time-window near-miss.
  var nearestGapSec = function (pool, ext, tMs) {
    if (isNaN(tMs)) return null;
    var best = null;
    pool.forEach(function (a) {
      if (a.ext !== ext) return;
      var gap = (tMs < a.startMs) ? (a.startMs - tMs) : (tMs > a.endMs ? tMs - a.endMs : 0);
      if (best === null || gap < best) best = gap;
    });
    return best === null ? null : Math.round(best / 1000);
  };

  // Candidates: SKIPPED (internal-only) groups holding an abandoned queue leg.
  var nCand = 0, nUnique = 0, nAmbig = 0, nMiss = 0;
  // Deeper breakdown of the unresolved pool:
  var nRecoverZeroTalk = 0;   // would UNIQUELY resolve if Talk=0 answered legs counted (ironclad)
  var nWindowNear = 0;        // ext answered a captured inbound, but the abandon is outside the window (risky to widen)
  var nChainOrUncaptured = 0; // ext never answered a captured inbound (chained transfer / uncaptured source)
  Object.keys(groups).forEach(function (root) {
    var g = groups[root];
    if (g.some(isIncoming)) return;
    var ab = g.filter(function (l) {
      return String(l[IC_COL.ABANDONED] || '').trim() === 'Abandoned' && icIsQueueName_(l[IC_COL.CALLEE_NAME]);
    })[0];
    if (!ab) return;
    nCand++;
    var ext = icDigits_(ab[IC_COL.CALLER]);                  // the agent who placed the transfer
    var queue = String(ab[IC_COL.CALLEE_NAME] || '').trim();
    var tMs = icParseTs_(ab[IC_COL.START]);
    var head = 'ABANDON ' + root + ' | ext ' + ext + ' -> ' + queue
      + ' @ ' + String(ab[IC_COL.START]).trim() + ' (wait ' + String(ab[IC_COL.CALL_TIME] || '').trim() + ')';
    var matches = agentBusy.filter(function (a) {
      return a.ext === ext && a.callId !== root && inWindow(a, tMs);
    });
    // S2C-1: unique per CALL, like the capture (one call can index the agent twice).
    var seenCall = {};
    matches = matches.filter(function (a) { if (seenCall[a.callId]) return false; seenCall[a.callId] = true; return true; });
    if (matches.length === 1) {
      nUnique++;
      var m = matches[0];
      Logger.log(head + '\n   => PATH: ' + (m.entry || '(direct)') + ' -> agent ' + ext
        + ' [inbound call ' + m.callId + ', caller ' + (m.caller || '?') + '] -> transfer ' + queue + ' (ABANDONED)');
    } else if (matches.length > 1) {
      nAmbig++;
      Logger.log(head + '\n   => AMBIGUOUS: ' + matches.length + ' concurrent inbound calls for ext ' + ext
        + ' -> ' + matches.map(function (m) { return m.callId; }).join(', '));
    } else {
      nMiss++;
      // Deepen: WHY did it miss, and would an ironclad relaxation resolve it?
      var zt = agentBusyZero.filter(function (a) {
        return a.ext === ext && a.callId !== root && inWindow(a, tMs);
      });
      if (zt.length === 1) {
        nRecoverZeroTalk++;
        var z = zt[0];
        Logger.log(head + '\n   => UNRESOLVED (RECOVERABLE -- Talk=0 answered leg): would UNIQUELY map to '
          + (z.entry || '(direct)') + ' inbound call ' + z.callId + ', caller ' + (z.caller || '?')
          + ' -- excluded only by the Talk>0 gate.');
      } else if (zt.length > 1) {
        Logger.log(head + '\n   => UNRESOLVED (Talk=0 legs AMBIGUOUS: ' + zt.length
          + ') -- not recoverable without guessing.');
      } else if (extEverAnswered[ext]) {
        nWindowNear++;
        var gapPos = nearestGapSec(agentBusy, ext, tMs);
        var gapAny = nearestGapSec(agentBusy.concat(agentBusyZero), ext, tMs);
        Logger.log(head + '\n   => UNRESOLVED (time-window near-miss): ext answered a captured inbound, but the abandon sits '
          + (gapPos != null ? gapPos + 's' : '?') + ' past the nearest Talk>0 window'
          + (gapAny != null ? ' (' + gapAny + 's from the nearest answered leg of any talk)' : '')
          + '. Widening the window risks ambiguity -- NOT ironclad.');
      } else {
        nChainOrUncaptured++;
        Logger.log(head + '\n   => UNRESOLVED (no captured inbound for ext ' + ext
          + '): the source call likely reached the agent via an internal transfer (chain) or was itself uncaptured. '
          + 'Needs hop-following -- separate effort.');
      }
    }
  });

  Logger.log('previewInternalTransferPaths(' + iso + '): ' + nCand + ' internal queue-abandon candidate(s) -- '
    + nUnique + ' unique-resolved, ' + nAmbig + ' AMBIGUOUS, ' + nMiss + ' unresolved.');
  if (nMiss) {
    Logger.log('  unresolved breakdown: ' + nRecoverZeroTalk + ' IRONCLAD-recoverable (Talk=0 unique-match), '
      + nWindowNear + ' time-window near-miss (risky to widen), '
      + nChainOrUncaptured + ' chained/uncaptured source (needs hop-following).');
    if (nRecoverZeroTalk > 0) {
      Logger.log('  => Admitting Talk=0 ANSWERED legs (still unique-match-only, no window change) would shrink '
        + 'unresolved from ' + nMiss + ' to ' + (nMiss - nRecoverZeroTalk) + ' with ZERO new ambiguity.');
    }
  }
}

/**
 * READ-ONLY deep-dive for the CHAINED/UNCAPTURED bucket of
 * previewInternalTransferPaths -- the internal queue-abandons where the
 * abandoning agent's extension never DIRECTLY answered a captured inbound
 * (so the base ext-match can't reach it: the caller arrived at that agent via
 * ANOTHER agent or a queue transfer). For each such case it dumps, PHI-masked,
 * HOW the call reached the abandoning agent (every leg that rang that ext,
 * nearest-in-time first: who was on the other end, whether that leg's call was
 * a captured inbound, and the disposition/talk/timing) and attempts a bounded
 * trace: 1-HOP (a single upstream agent who rang X uniquely answered a
 * captured inbound overlapping the abandon), then 2-HOP (when X was reached
 * via a QUEUE ring inside an INTERNAL source group, that queue leg is
 * intra-group routing -- the entrant is the group's own originating ext, so
 * the same overlap check runs on the source group's originators; learned from
 * the first pasted-log review). A chain that stays internal at EVERY hop with
 * no concurrent captured inbound anywhere is classified INTERNAL-ORIGIN: no
 * external caller exists on it, so there is no caller journey to enrich and
 * the base build leaving it alone is correct (corroborated when the source
 * call continued well past the abandon -- it was not holding a departing
 * caller). The tally says how many chained cases each unique trace depth
 * would surface, so a follow-up capture change can be judged against the
 * same 0-ambiguity bar as the base build. Writes nothing; safe to delete.
 *
 * PHI: external caller numbers/names are NEVER printed -- only internal
 * extensions, queue tokens, and timings. CDR Import editor:
 *   previewInternalTransferChains('2026-07-20')   // no arg -> latest sheet
 */
/**
 * PURE. Classifies a CALLER cell for the chain preview's log without printing
 * who called. CNH-5 (cycle 262 Batch 2, scan F53): the `other` branch used to
 * print the cell's first 24 characters -- a 6-9 digit number (a short or
 * partial caller number) or a caller's name, against this tool's own "never
 * printed". It now prints the cell's SHAPE; the anonymous markers the capture
 * itself recognizes (icIsAnonymous_) are the only words shown.
 */
function icChainCallerInfo_(cell) {
  var raw = String(cell == null ? '' : cell).trim();
  if (icExternalNumber_(raw)) return { kind: 'external', ext: '', show: '(external caller)' };
  if (/queue/i.test(raw)) return { kind: 'queue', ext: icDigits_(raw), show: raw.slice(0, 40) };
  var d = icDigits_(raw);
  if (d && /^\d{2,5}$/.test(d)) return { kind: 'ext', ext: d, show: 'ext ' + d };
  var show = '(blank)';
  if (raw) {
    show = d.length >= 6 ? '(' + d.length + '-digit number)'
      : icIsAnonymous_(raw) ? '(anonymous)'
      : '(text, ' + raw.length + ' chars)';
  }
  return { kind: 'other', ext: '', show: show };
}

function previewInternalTransferChains(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = null, iso = dateIso || '';
  if (dateIso) {
    sheet = ss.getSheetByName('Call_Legs_' + dateIso);
  } else {
    ss.getSheets().forEach(function (s) {
      var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
      if (m && m[1] > iso) { iso = m[1]; sheet = s; }
    });
  }
  if (!sheet) { Logger.log('previewInternalTransferChains: no Call_Legs sheet for ' + (dateIso || '(latest)') + '.'); return; }

  var rows = sheet.getDataRange().getDisplayValues();
  rows.shift();

  // Group by root (Parent if present, else own) -- same stitching as capture.
  var groups = {};
  rows.forEach(function (r) {
    var own = String(r[IC_COL.CALL_ID] || '').trim();
    if (!own) return;
    var parent = String(r[IC_COL.PARENT_CALL_ID] || '').trim();
    var root = (parent && parent.toUpperCase() !== 'N/A') ? parent : own;
    (groups[root] = groups[root] || []).push(r);
  });
  var isIncoming = function (l) { return String(l[IC_COL.DIRECTION] || '').trim() === 'Incoming'; };
  var captured = {};
  Object.keys(groups).forEach(function (root) { captured[root] = groups[root].some(isIncoming); });

  // Classify a caller cell without leaking PHI.
  var callerInfo = icChainCallerInfo_;

  // Flatten every leg with parsed fields, for the neighborhood scan.
  var allLegs = [];
  Object.keys(groups).forEach(function (root) {
    groups[root].forEach(function (l) {
      var ci = callerInfo(l[IC_COL.CALLER]);
      allLegs.push({
        root: root, captured: captured[root],
        dir: String(l[IC_COL.DIRECTION] || '').trim(),
        caller: ci,
        calleeExt: icDigits_(l[IC_COL.CALLEE]),
        answered: String(l[IC_COL.ANSWERED] || '').trim() === 'Answered',
        missed: String(l[IC_COL.MISSED] || '').trim() === 'Missed',
        abandoned: String(l[IC_COL.ABANDONED] || '').trim() === 'Abandoned',
        talk: icTimeToSec_(l[IC_COL.TALK]),
        startMs: icParseTs_(l[IC_COL.START]),
        connMs: icParseTs_(l[IC_COL.CONNECTED]),
        stopMs: icParseTs_(l[IC_COL.STOP])
      });
    });
  });

  // ext -> answered a captured inbound (Talk>0): the base build's resolvable set.
  var extAnsweredCaptured = {};
  allLegs.forEach(function (a) {
    if (a.captured && a.answered && a.talk > 0 && a.calleeExt) extAnsweredCaptured[a.calleeExt] = true;
  });

  var nCase = 0, nOneHop = 0, nTwoHop = 0, nInternalOrigin = 0, nViaQueue = 0, nNoSource = 0, nSelfOriginated = 0, nAssistOnOutbound = 0;
  Object.keys(groups).forEach(function (root) {
    if (captured[root]) return;
    var g = groups[root];
    var ab = g.filter(function (l) {
      return String(l[IC_COL.ABANDONED] || '').trim() === 'Abandoned' && icIsQueueName_(l[IC_COL.CALLEE_NAME]);
    })[0];
    if (!ab) return;
    var X = icDigits_(ab[IC_COL.CALLER]);
    var T = icParseTs_(ab[IC_COL.START]);
    if (!X || isNaN(T)) return;
    if (extAnsweredCaptured[X]) return;   // handled by the base build / near-miss bucket, not chained
    nCase++;
    var queue = String(ab[IC_COL.CALLEE_NAME] || '').trim();
    Logger.log('CHAIN CASE ' + nCase + ': ext ' + X + ' -> ' + queue + ' ABANDONED @ '
      + String(ab[IC_COL.START]).trim() + ' (internal group ' + root + ')');

    // (a) Every leg that RANG ext X, nearest to the abandon time first.
    var delivered = allLegs.filter(function (a) { return a.calleeExt === X && !isNaN(a.startMs) && a.root !== root; })
      .sort(function (p, q) { return Math.abs(p.startMs - T) - Math.abs(q.startMs - T); })
      .slice(0, 6);
    if (!delivered.length) {
      Logger.log('   (nothing in this sheet rang ext ' + X + ' -- source call is outside the day / uncaptured)');
    }
    // OWNER NOTE 2026-08-24: on TRANSFERS the raw feed often puts the agent who
    // RECEIVES the call in the CALLER column, with Callee=CallRecording (620)
    // and Callee Name=N/A. Both this scan and the real matcher's agentBusy
    // index key on the CALLEE ext, so that leg shape is invisible to them --
    // which would make "nothing handed X a caller" a statement about evidence
    // never examined rather than about the call. List the CALLER-side legs too,
    // OBSERVATION ONLY: no verdict below reads them until the shape is
    // understood from a real sample.
    var xAsCaller = allLegs.filter(function (a) {
      return a.caller.kind === 'ext' && a.caller.ext === X && !isNaN(a.startMs) && a.root !== root;
    }).sort(function (p2, q2) { return Math.abs(p2.startMs - T) - Math.abs(q2.startMs - T); }).slice(0, 6);
    xAsCaller.forEach(function (a) {
      var spansT = (!isNaN(a.connMs) && !isNaN(a.stopMs) && T >= a.connMs - 5000 && T <= a.stopMs + 5000);
      Logger.log('   -- ext ' + X + ' AS CALLER -> ' + (a.calleeExt || '(no ext)')
        + ' | group ' + a.root + (a.captured ? ' [CAPTURED inbound]' : ' [internal]')
        + ' | ' + a.dir
        + ' | ' + (a.answered ? 'Answered talk=' + a.talk + 's' : (a.missed ? 'Missed' : (a.abandoned ? 'Abandoned' : '-')))
        + ' | ' + (isNaN(a.connMs) ? '--:--:--' : icIsoTime_(a.connMs)) + '..' + (isNaN(a.stopMs) ? '--:--:--' : icIsoTime_(a.stopMs))
        + ' | dT ' + Math.round((a.startMs - T) / 1000) + 's'
        + (spansT ? '  <<< SPANS THE ABANDON' : ''));
    });
    delivered.forEach(function (a) {
      Logger.log('   <- rung by ' + a.caller.show + ' | group ' + a.root
        + (a.captured ? ' [CAPTURED inbound]' : ' [internal]') + ' | ' + a.dir
        + ' | ' + (a.answered ? 'Answered talk=' + a.talk + 's' : (a.missed ? 'Missed' : (a.abandoned ? 'Abandoned' : '-')))
        + ' | ' + (isNaN(a.connMs) ? '--:--:--' : icIsoTime_(a.connMs)) + '..' + (isNaN(a.stopMs) ? '--:--:--' : icIsoTime_(a.stopMs))
        + ' | dT ' + Math.round((a.startMs - T) / 1000) + 's');
    });

    // (b) Bounded 1-HOP trace: did a single upstream AGENT (an ext, not a queue)
    //     who rang X also answer a captured inbound overlapping the abandon?
    //
    // TEMPORAL GUARD (2026-08-24): the hand-off to X must PRECEDE the abandon
    // it supposedly caused -- for the chain to be real, X has to be HOLDING the
    // caller at T. The rule below used to accept ANY leg on which Y rang X,
    // with no time constraint, while checking only that Y was on a captured
    // call at T. Measured on the owner's 2026-08-21 run: the lone chained case
    // reported "1-HOP RESOLVABLE (unique)" off a leg where Y rang X 946s AFTER
    // the abandon -- a temporally impossible chain scored as a clean unique
    // match. Same overlap rule the real R11-N matcher applies to the answering
    // agent, now applied to X's own delivered leg.
    var deliveredAtT = delivered.filter(function (a) {
      return a.answered && a.talk > 0 && !isNaN(a.connMs) && !isNaN(a.stopMs)
        && T >= a.connMs - 5000 && T <= a.stopMs + 5000;
    });
    if (delivered.length && !deliveredAtT.length) {
      Logger.log('   (no delivered leg had ext ' + X + ' on a call AT the abandon time -- '
        + 'the nearest is ' + Math.round((delivered[0].startMs - T) / 1000) + 's away)');
    }
    // VALIDATED 2026-08-21 (owner leg sample): the concurrent call an assisting
    // agent is on can be OUTBOUND -- Marie (279) was on an Outgoing leg to a
    // patient and dialed A_Q_Spanish for translation. agentBusy (and this scan)
    // index the CALLEE ext, so an agent on an outbound call is invisible to
    // both, and the case looks like an unexplained chain. It is not a chain at
    // all: nobody handed them a caller, so no inbound journey exists to enrich.
    // Detected here so the tally names the real shape. (CallRecording legs --
    // caller=agent, callee=CallRecording, talk=0 -- are recording artifacts and
    // are excluded by the talk>0 condition, not evidence of anything.)
    var outboundAtT = null;
    allLegs.forEach(function (a) {
      if (outboundAtT) return;
      if (a.caller.kind !== 'ext' || a.caller.ext !== X) return;
      if (a.dir !== 'Outgoing' || !a.answered || !(a.talk > 0)) return;
      if (isNaN(a.connMs) || isNaN(a.stopMs)) return;
      if (T >= a.connMs - 5000 && T <= a.stopMs + 5000) outboundAtT = a;
    });
    var upstreamAgents = {};
    deliveredAtT.forEach(function (a) { if (a.caller.kind === 'ext' && a.caller.ext) upstreamAgents[a.caller.ext] = true; });
    var overlapRootsFor = function (Y) {
      var hr = {};
      allLegs.forEach(function (a) {
        if (a.captured && a.answered && a.talk > 0 && a.calleeExt === Y
            && !isNaN(a.connMs) && !isNaN(a.stopMs) && T >= a.connMs - 5000 && T <= a.stopMs + 5000) {
          hr[a.root] = Y;
        }
      });
      return hr;
    };
    var hopRoots = {};
    Object.keys(upstreamAgents).forEach(function (Y) {
      var hr = overlapRootsFor(Y);
      Object.keys(hr).forEach(function (r) { hopRoots[r] = hr[r]; });
    });
    // Hop 2 (from the first pasted-log review): when X was reached via a QUEUE
    // ring INSIDE an internal source group, that queue leg is intra-group
    // routing -- the entrant is the group's own originating ext (visible in the
    // same group), not an unknown queue membership. So the SAME captured-
    // overlap check runs on each internal source group's originators too.
    var hop2Agents = {};
    deliveredAtT.forEach(function (a) {
      if (a.captured) return;
      (groups[a.root] || []).forEach(function (l) {
        var ci = callerInfo(l[IC_COL.CALLER]);
        if (ci.kind === 'ext' && ci.ext && ci.ext !== X) hop2Agents[ci.ext] = true;
      });
    });
    var hop2Roots = {};
    Object.keys(hop2Agents).forEach(function (Y) {
      var hr = overlapRootsFor(Y);
      Object.keys(hr).forEach(function (r) { hop2Roots[r] = hr[r]; });
    });
    // Corroboration: an internal source call that kept going well PAST the
    // abandon was not holding a caller who left at the abandon -- the strongest
    // internal-origin tell.
    var continuedSec = null;
    delivered.forEach(function (a) {
      if (a.captured || isNaN(a.connMs) || isNaN(a.stopMs)) return;
      if (a.connMs <= T && a.stopMs >= T) {
        var c = Math.round((a.stopMs - T) / 1000);
        if (continuedSec == null || c > continuedSec) continuedSec = c;
      }
    });
    var roots = Object.keys(hopRoots);
    var roots2 = Object.keys(hop2Roots);
    if (roots.length === 1) {
      nOneHop++;
      Logger.log('   => 1-HOP RESOLVABLE (unique): captured inbound ' + roots[0]
        + ' answered by ext ' + hopRoots[roots[0]] + ' -> transferred to ext ' + X
        + ' -> ' + queue + ' (ABANDONED).');
    } else if (roots.length > 1) {
      Logger.log('   => 1-hop AMBIGUOUS: ' + roots.length + ' upstream captured inbounds -- would not auto-resolve.');
    } else if (roots2.length === 1) {
      nTwoHop++;
      Logger.log('   => 2-HOP RESOLVABLE (unique): captured inbound ' + roots2[0]
        + ' answered by ext ' + hop2Roots[roots2[0]] + ' -> (internal group / queue ring) -> ext ' + X
        + ' -> ' + queue + ' (ABANDONED).');
    } else if (roots2.length > 1) {
      Logger.log('   => 2-hop AMBIGUOUS: ' + roots2.length + ' upstream captured inbounds via the source group\'s originators -- would not auto-resolve.');
    } else if (delivered.length && delivered.every(function (a) { return !a.captured || !(a.connMs <= T && a.stopMs >= T); })
               && Object.keys(hop2Agents).length) {
      nInternalOrigin++;
      Logger.log('   => INTERNAL-ORIGIN: the upstream chain is internal at every hop (originator ext '
        + Object.keys(hop2Agents).join(', ') + ') with no concurrent captured inbound anywhere -- '
        + 'no external caller exists on this chain, so there is NO caller journey to enrich; the base build '
        + 'leaving it alone is CORRECT.'
        + (continuedSec != null && continuedSec > 60
            ? (' Corroboration: the source call continued ' + continuedSec + 's PAST the abandon -- it was not holding a departing caller.')
            : ''));
    } else if (outboundAtT) {
      nAssistOnOutbound++;
      Logger.log('   => ASSIST DURING AN OUTBOUND CALL (not a transfer): ext ' + X
        + ' was on an OUTGOING call to ' + (outboundAtT.calleeExt ? '(external number)' : '(unknown)')
        + ' spanning the abandon (' + icIsoTime_(outboundAtT.connMs) + '..' + icIsoTime_(outboundAtT.stopMs)
        + ', talk ' + outboundAtT.talk + 's) and dialed ' + queue + ' for assistance. Nobody handed them '
        + 'a caller, so there is NO inbound caller journey to enrich -- hop-following cannot fix this '
        + 'shape at any depth. The abandon itself is still captured as an internal-origin record, so '
        + 'the receiving queue keeps its own "path" drill.');
    } else if (delivered.length && !deliveredAtT.length) {
      nSelfOriginated++;
      Logger.log('   => NO INBOUND HAND-OFF AT THE ABANDON TIME: no leg RINGING ext ' + X
        + ' had them on a call at T. That points to a self-originated queue call (nothing '
        + 'upstream to enrich, unfixable by hop-following at any depth) -- BUT read the '
        + '"AS CALLER" lines above before concluding it: on transfers the feed can put the '
        + 'receiving agent in the caller column (Callee=CallRecording), and this scan keys on '
        + 'the callee ext, so a hand-off can be real and simply unseen here.');
    } else if (delivered.some(function (a) { return a.caller.kind === 'queue'; })) {
      nViaQueue++;
      Logger.log('   => reached ext ' + X + ' via a QUEUE ring (not an agent transfer) -- upstream is whoever entered that queue; needs queue-membership tracing, not a 1-hop agent trace.');
    } else if (!delivered.length) {
      nNoSource++;
    } else {
      Logger.log('   => no upstream captured inbound within window -- deeper chain (2+ hops) or the source leg was itself uncaptured.');
    }
  });

  Logger.log('previewInternalTransferChains(' + iso + '): ' + nCase + ' chained/uncaptured case(s) -- '
    + nOneHop + ' resolvable via a UNIQUE 1-hop agent trace, ' + nTwoHop + ' via a unique 2-hop trace, '
    + nInternalOrigin + ' INTERNAL-ORIGIN (no external caller; nothing to enrich), '
    + nViaQueue + ' reached via a queue ring, '
    + nAssistOnOutbound + ' ASSIST-DURING-OUTBOUND (agent was on an outgoing call; not a transfer), '
    + nSelfOriginated + ' with NO inbound hand-off at the abandon time (see the AS CALLER lines), '
    + nNoSource + ' with no source leg in the sheet.');
  Logger.log('  (Paste this whole log back: the "<- rung by" lines show the real link structure so the '
    + 'accurate join for these can be designed against the same 0-ambiguity bar.)');
}

// ── Date-selectable wrappers for the transfer-path diagnostics ──────────────
//
// The Apps Script Run picker can't pass arguments, so the two preview
// diagnostics were latest-sheet-only unless invoked from code. These wrappers
// resolve a target date three ways, in order:
//   1. A UI PROMPT (when run from the spreadsheet's CDR Tools menu — the
//      normal path): type a YYYY-MM-DD, or leave blank for the latest sheet.
//   2. The TRANSFER_PREVIEW_DATE Script Property (editor runs, where getUi()
//      has no context — the DQE_PARITY_FROM pattern; clear it to fall back).
//   3. The latest Call_Legs_* sheet (the diagnostics' own default).
// Output still lands in the execution log / Executions panel either way.

function icPreviewDateArg_() {
  var raw = '';
  try {
    var ui = SpreadsheetApp.getUi();
    var resp = ui.prompt('Preview date',
      'Call_Legs date to analyze (YYYY-MM-DD).\nLeave blank for the most recent sheet.',
      ui.ButtonSet.OK_CANCEL);
    if (resp.getSelectedButton() !== ui.Button.OK) return { cancelled: true };
    raw = String(resp.getResponseText() || '').trim();
  } catch (e) {
    // No UI context (editor run) -> Script Property fallback.
    try {
      raw = String(PropertiesService.getScriptProperties()
        .getProperty('TRANSFER_PREVIEW_DATE') || '').trim();
      if (raw) Logger.log('Using TRANSFER_PREVIEW_DATE=' + raw
        + ' (no UI context; clear the Script Property to use the latest sheet).');
    } catch (pe) { raw = ''; }
  }
  if (!raw) return { dateIso: null };   // latest sheet
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    Logger.log('Invalid date "' + raw + '" — expected YYYY-MM-DD. Aborting.');
    return { cancelled: true };
  }
  return { dateIso: raw };
}

/** Menu/editor wrapper: previewInternalTransferChains for a chosen date. */
function previewInternalTransferChainsForDate() {
  var arg = icPreviewDateArg_();
  if (arg.cancelled) return;
  previewInternalTransferChains(arg.dateIso);
}

/** Menu/editor wrapper: previewInternalTransferPaths for a chosen date. */
function previewInternalTransferPathsForDate() {
  var arg = icPreviewDateArg_();
  if (arg.cancelled) return;
  previewInternalTransferPaths(arg.dateIso);
}

/**
 * READ-ONLY diagnostic for the Step 4 outbound assist link -- the validation
 * run R11-N got before IT shipped, and that the outbound match did not.
 *
 * It does NOT re-implement the matching rule. It runs the REAL
 * `buildInboundCallRecords_` over a Call_Legs_<iso> sheet and reports what
 * capture WOULD store, so the preview cannot drift from production the way a
 * parallel implementation would (the lesson from the chain diagnostic, whose
 * hand-written 1-hop rule "resolved" a temporally impossible chain).
 *
 * Writes nothing. Reads only the sheet -- no Neon -- so it runs during an
 * outage. CDR Import editor: previewOutboundAssistLinks('2026-08-21')
 * (no arg -> the most recent Call_Legs_* sheet).
 *
 * What to look for: every OUTBOUND-linked line names the assist and the call
 * it was linked to. Spot-check a few against the raw legs -- the requester
 * must have been ON that outbound call at the assist time. UNLINKED lines are
 * the honest residue (0 or >1 candidates); they are not failures, they are the
 * unique-match rule declining to guess.
 */
function previewOutboundAssistLinks(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = null, iso = dateIso || '';
  if (dateIso) {
    sheet = ss.getSheetByName('Call_Legs_' + dateIso);
  } else {
    ss.getSheets().forEach(function (s) {
      var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
      if (m && m[1] > iso) { iso = m[1]; sheet = s; }
    });
  }
  if (!sheet) {
    Logger.log('previewOutboundAssistLinks: no Call_Legs sheet for %s.', dateIso || '(latest)');
    return;
  }

  var rows = sheet.getDataRange().getDisplayValues();
  rows.shift();
  var records = buildInboundCallRecords_(rows) || [];
  // CNH-7: a placed-and-handed-over call is marked internal but is not an assist request.
  var internal = records.filter(function (r) { return r.isInternal && !r.handOver; });

  // A CDR root is a leg TREE, not a call: a warm transfer can put an internal
  // assist and a colleague's external leg under ONE root, so that root is
  // written to inbound_calls (is_internal) AND captured by outbound_calls. The
  // link's temporal claim still holds -- outboundBusy keys on the outgoing
  // leg's own caller ext -- but the id no longer names one thing, so COUNT the
  // overlap on every run instead of eyeballing it (measured 6 of 28 on
  // 2026-08-24, all in the answered population, none among the abandons the
  // drill actually serves).
  var internalIds = {};
  internal.forEach(function (r) { internalIds[r.callId] = r; });

  var nOut = 0, nIn = 0, nNone = 0, shared = [];
  internal.forEach(function (r) {
    var kind = r.relatedCallKind || null;
    var who = (r.originAgent || '(unknown requester)')
      + (r.originDept ? ' [' + r.originDept + ']' : '');
    var head = 'ASSIST ' + r.callId + ' @ ' + (r.callStart || '--:--:--')
      + ' -> ' + (r.entryQueue || '(no queue)')
      + ' (' + (r.disposition || '?') + ', wait ' + (r.waitSeconds == null ? '?' : r.waitSeconds) + 's)'
      + ' | by ' + who;
    if (kind === 'outbound') {
      nOut++;
      var alsoAssist = internalIds[r.relatedCallId];
      if (alsoAssist) shared.push(r);
      Logger.log(head + '\n   => LINKED to OUTBOUND call ' + r.relatedCallId
        + ' -- the requester was on that call at the assist time. '
        + 'Spot-check: the outbound group must show them Answered with talk>0 spanning '
        + (r.callStart || 'the assist') + '.'
        + (alsoAssist
            ? '\n   ** SHARED ROOT: ' + r.relatedCallId + ' is ALSO an assist record in this run'
              + ' (@ ' + (alsoAssist.callStart || '--:--:--')
              + ' by ' + (alsoAssist.originAgent || '(unknown)') + ' -> '
              + (alsoAssist.entryQueue || '(no queue)') + ').'
              + ' One leg tree, two calls -- the link is still leg-backed, but that id'
              + ' names a row in BOTH inbound_calls and outbound_calls.'
            : ''));
    } else if (kind === 'inbound') {
      nIn++;
      Logger.log(head + '\n   => linked to INBOUND call ' + r.relatedCallId
        + ' (a handed-over customer -- the stronger relationship, which always wins).');
    } else {
      nNone++;
      Logger.log(head + '\n   => NOT LINKED (0 or >1 concurrent candidates -- the unique-match '
        + 'rule declining to guess; the receiving queue still gets its own path drill).');
    }
  });

  Logger.log('previewOutboundAssistLinks(%s): %s internal assist record(s) -- '
    + '%s linked to an OUTBOUND call, %s to an inbound call, %s unlinked.',
    iso, internal.length, nOut, nIn, nNone);
  var nAband = internal.filter(function (r) { return r.disposition === 'abandoned'; }).length;
  var nAbandLinked = internal.filter(function (r) {
    return r.disposition === 'abandoned' && r.relatedCallKind;
  }).length;
  Logger.log('  Drill population: %s abandoned (%s of them linked to a requester context). '
    + 'The rest are answered/missed assists no surface drills -- the receiving dept\'s '
    + 'path button hangs off a DQE queue-only ABANDON.', nAband, nAbandLinked);
  Logger.log('  Shared-root overlap: %s of %s OUTBOUND links point at a root that is ALSO an '
    + 'assist record here (one leg tree holding two people\'s calls). Above ~0 this is '
    + 'expected on warm transfers; a rise means more trees are merging.', shared.length, nOut);
  Logger.log('  Nothing was written. Every figure above is what the next import '
    + 'WOULD store for this date (it runs the real record builder).');
}

/** Menu/editor wrapper with the shared date prompt. */
function previewOutboundAssistLinksForDate() {
  var arg = icPreviewDateArg_();
  if (arg.cancelled) return;
  previewOutboundAssistLinks(arg.dateIso);
}

// ── WS-1 verification: internal-call wait, BEFORE vs AFTER ───────────────────
// READ-ONLY. Rebuilds the inbound records from surviving Call_Legs_* sheets
// with the CURRENT capture code and prints, for every internal-origin record,
// the wait the old rule measured (from the group's earliest leg) beside the
// wait the new rule measures (from the requester's queue leg). Writes nothing.
//
// How to read it (Logger):
//   * UNCHANGED -- the queue leg WAS the earliest leg, so both rules agree.
//     This should be most internal records.
//   * CHANGED   -- a colleague's leg started earlier under the same root; the
//     line names both legs so you can check the new start is the requester's.
//     The new wait is always SHORTER, by exactly the gap between the two legs.
//   * SUSPECT   -- the new wait is LONGER than the old, or one side is blank
//     where the other is not. The rule cannot produce this; any SUSPECT line is
//     a bug to report.
//   * External (customer) records are checked too and must show 0 changed.
//   * "Neon has" is what inbound_calls stores today: it reads the OLD value
//     until the date is re-imported after the deploy, then the NEW one. Use it
//     to confirm a re-import took (Manual Export of that date).
// Times are PST, as call_start stores them (the dashboard shows CST = +2h).
var WS_PREVIEW_DETAIL_CAP_ = 200;

/** EDITOR-RUN / menu, read-only. `dateIso` 'YYYY-MM-DD', 'all', or blank = latest sheet. */
function previewInternalWaitStart(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = [];
  ss.getSheets().forEach(function (s) {
    var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
    if (m) sheets.push({ iso: m[1], sheet: s });
  });
  sheets.sort(function (a, b) { return a.iso < b.iso ? -1 : 1; });
  if (dateIso && dateIso !== 'all') {
    sheets = sheets.filter(function (x) { return x.iso === dateIso; });
  } else if (!dateIso) {
    sheets = sheets.slice(-1);
  }
  var out = { dates: [], internal: 0, unchanged: 0, changed: 0, suspect: 0,
              external: 0, externalChanged: 0, maxCutSec: 0, rows: [],
              neonChecked: false, neonOld: 0, neonNew: 0, neonOther: 0, neonMissing: 0,
              stoppedAtBudget: false };
  if (!sheets.length) {
    Logger.log('previewInternalWaitStart: no Call_Legs sheet for %s.', dateIso || '(latest)');
    return out;
  }
  var t0 = Date.now(), budget = 4 * 60 * 1000;
  for (var i = 0; i < sheets.length; i++) {
    if (Date.now() - t0 > budget) { out.stoppedAtBudget = true; break; }
    var rows = sheets[i].sheet.getDataRange().getDisplayValues();
    rows.shift();
    var recs = buildInboundCallRecords_(rows, { waitDiag: true }) || [];
    var day = { iso: sheets[i].iso, internal: 0, changed: 0, suspect: 0, externalChanged: 0 };
    recs.forEach(function (r) {
      var before = r._waitFirstLeg, after = r.waitSeconds;
      if (!r.isInternal || r.handOver) {   // CNH-7: a hand-over is measured as the external call it is
        out.external++;
        if (before !== after) { out.externalChanged++; day.externalChanged++; }
        return;
      }
      out.internal++; day.internal++;
      var kind;
      if (before === after) kind = 'UNCHANGED';
      else if (before == null || after == null || after > before) kind = 'SUSPECT';
      else kind = 'CHANGED';
      if (kind === 'UNCHANGED') { out.unchanged++; return; }
      if (kind === 'SUSPECT') { out.suspect++; day.suspect++; } else { out.changed++; day.changed++; }
      if (kind === 'CHANGED') out.maxCutSec = Math.max(out.maxCutSec, before - after);
      out.rows.push({ kind: kind, date: r.callDate, callId: r.callId, callStart: r.callStart,
                      queue: r.entryQueue, disposition: r.disposition, requester: r.originAgent,
                      before: before, after: after, oldStart: r._waitOldStartLeg,
                      newStart: r._waitNewStartLeg, neon: undefined });
    });
    out.dates.push(day);
  }

  // Best-effort: what Neon stores today for the changed records.
  if (out.rows.length) {
    var conn = null;
    try {
      conn = getReachableNeonConn_();
      if (conn) {
        var isos = out.dates.map(function (d) { return d.iso; });
        var st = conn.createStatement();
        try { st.setQueryTimeout(30); } catch (e) { /* best-effort */ }
        var rs = st.executeQuery("SELECT COALESCE(json_agg(json_build_array(call_date::text, call_id, wait_seconds)), '[]')::text "
          + "FROM inbound_calls WHERE COALESCE(is_internal, FALSE) AND call_date BETWEEN '"
          + isos[0] + "'::date AND '" + isos[isos.length - 1] + "'::date");
        var stored = {};
        var storedJson = (rs.next() ? rs.getString(1) : '[]') || '[]';
        if (typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(storedJson.length, 'preview:internal-wait');   // EG-1
        JSON.parse(storedJson).forEach(function (x) {
          stored[x[0] + '|' + x[1]] = x[2];
        });
        rs.close(); st.close();
        out.neonChecked = true;
        out.rows.forEach(function (row) {
          var key = row.date + '|' + row.callId;
          if (!(key in stored)) { row.neon = 'not in Neon'; out.neonMissing++; return; }
          var v = stored[key];
          if (v === row.after) { row.neon = v + 's (NEW)'; out.neonNew++; }
          else if (v === row.before) { row.neon = v + 's (old)'; out.neonOld++; }
          else { row.neon = (v == null ? 'blank' : v + 's') + ' (neither)'; out.neonOther++; }
        });
      }
    } catch (e) {
      Logger.log('previewInternalWaitStart: Neon read skipped -- ' + (e && e.message ? e.message : e));
    } finally {
      if (conn) { try { conn.close(); } catch (ce) {} }
    }
  }

  Logger.log('previewInternalWaitStart (READ-ONLY): ' + out.dates.length + ' date(s) '
    + (out.dates.length ? out.dates[0].iso + '..' + out.dates[out.dates.length - 1].iso : '')
    + (out.stoppedAtBudget ? ' -- STOPPED at the 4-min budget; run a single date for the rest' : ''));
  Logger.log('  Internal records: ' + out.internal + ' | UNCHANGED ' + out.unchanged
    + ' | CHANGED ' + out.changed + (out.changed ? ' (largest cut ' + out.maxCutSec + 's)' : '')
    + ' | SUSPECT ' + out.suspect + (out.suspect ? '  <-- should be 0, report these' : ''));
  Logger.log('  External records: ' + out.external + ' | changed ' + out.externalChanged
    + (out.externalChanged ? '  <-- should be 0, report this' : ' (expected 0)'));
  if (out.neonChecked) {
    Logger.log('  Neon today, for the changed records: ' + out.neonOld + ' still old (not re-imported yet), '
      + out.neonNew + ' already NEW, ' + out.neonOther + ' neither, ' + out.neonMissing + ' not in Neon.');
  } else if (out.rows.length) {
    Logger.log('  Neon not checked (unreachable or NEON_* unset) -- the before/after above stands on its own.');
  }
  if (out.dates.length > 1) {
    out.dates.forEach(function (d) {
      Logger.log('  ' + d.iso + ': ' + d.internal + ' internal, ' + d.changed + ' changed'
        + (d.suspect ? ', ' + d.suspect + ' SUSPECT' : '') + (d.externalChanged ? ', ' + d.externalChanged + ' EXTERNAL changed' : ''));
    });
  }
  // SUSPECT first, then the biggest cuts.
  out.rows.sort(function (a, b) {
    if (a.kind !== b.kind) return a.kind === 'SUSPECT' ? -1 : 1;
    return (b.before - b.after) - (a.before - a.after);
  });
  out.rows.slice(0, WS_PREVIEW_DETAIL_CAP_).forEach(function (row) {
    Logger.log(row.kind + ' ' + row.date + ' ' + row.callId + ' @ ' + (row.callStart || '?')
      + ' -> ' + (row.queue || '(no queue)') + ' (' + (row.disposition || '?') + ')'
      + ' | requester ' + (row.requester || '(unknown)')
      + '\n   wait BEFORE ' + (row.before == null ? 'blank' : row.before + 's')
      + '  AFTER ' + (row.after == null ? 'blank' : row.after + 's')
      + (row.before != null && row.after != null ? '  (' + (row.after - row.before) + 's)' : '')
      + '\n   before started at: ' + row.oldStart
      + '\n   after starts at:   ' + row.newStart
      + (row.neon !== undefined ? '\n   Neon has: ' + row.neon : ''));
  });
  if (out.rows.length > WS_PREVIEW_DETAIL_CAP_) {
    Logger.log('... ' + (out.rows.length - WS_PREVIEW_DETAIL_CAP_) + ' more not shown (the largest cuts are listed first).');
  }
  return out;
}

/** CDR Tools menu: pick a date (blank = latest). */
function previewInternalWaitStartForDate() {
  var arg = icPreviewDateArg_();
  if (arg.cancelled) return;
  previewInternalWaitStart(arg.dateIso);
}
/** CDR Tools menu: every surviving Call_Legs date (summary per date). */
function previewInternalWaitStartAllDates() { return previewInternalWaitStart('all'); }

/**
 * READ-ONLY leg-shape probe (broad-scan 2026-09-23 follow-ups S2C-5 + S2C-1,
 * owner-requested 2026-09-28). Writes nothing; prints COUNTS only -- no phone
 * number, caller name or call id leaves the function. Two questions:
 *
 * (A) S2C-5 -- can ONE direct call produce MORE THAN ONE call id for the same
 *     agent? The Direct metrics dedupe inbound rings per CALL_ID; the design
 *     said per PARENT call. If a direct call to a desk extension also forks to
 *     the agent's mobile / softphone as extra legs with their own call ids, the
 *     per-CALL_ID key counts that one ring more than once. Owner expectation:
 *     never. `multiCidPairs` > 0 would contradict it.
 *
 * (B) S2C-1 -- which leg shows the ANSWERING agent on an answered inbound call?
 *     The transfer-abandon + related-call matchers (`agentBusy`) key on the
 *     answer leg's CALLEE extension. If on some calls the only answered talk
 *     leg is the agent's OUTGOING leg (CALLEE = the customer's number, the
 *     agent's extension in CALLER), those calls are invisible to the matchers.
 *     `calleeExtAnswer` = visible; `onlyExternalCallee` = invisible, split by
 *     whether that leg's CALLER is an extension (the fix would read it there).
 *     First run (2026-09-24): 561 visible, 22 invisible (20 with an extension
 *     in CALLER), 0 neither -- so the matchers now read that leg's CALLER
 *     (icAnswerLegAgent_) and count matches per CALL (icDistinctRoots_).
 *
 * CDR Import editor (off the CDR Tools menu since the 2026-10-05 tidy):
 *   previewCallLegShapes('2026-09-24')   // no arg -> latest Call_Legs sheet
 */
function previewCallLegShapes(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = null, iso = dateIso || '';
  if (dateIso) {
    sheet = ss.getSheetByName('Call_Legs_' + dateIso);
  } else {
    ss.getSheets().forEach(function (s) {
      var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
      if (m && m[1] > iso) { iso = m[1]; sheet = s; }
    });
  }
  if (!sheet) { Logger.log('previewCallLegShapes: no Call_Legs sheet for ' + (dateIso || '(latest)') + '.'); return null; }
  var legs = sheet.getDataRange().getDisplayValues();
  legs.shift();   // header row

  var maps = { extToAgent: {}, queueExtSet: new Set() };
  try {
    var cfg = SpreadsheetApp.openById(getTargetSsId_()).getSheetByName('DO NOT EDIT!');
    if (cfg && typeof dcBuildExtMaps_ === 'function') maps = dcBuildExtMaps_(cfg);
  } catch (e) {
    Logger.log('previewCallLegShapes: roster read failed (' + (e && e.message ? e.message : e)
      + ') -- part A cannot attribute agents and will report zero.');
  }
  var out = callLegShapeTally_(legs, maps);
  out.date = iso || dateIso;
  var lines = [];
  var say = function (t) { lines.push(t); Logger.log(t); };
  say('previewCallLegShapes ' + out.date + ' -- READ-ONLY, counts only.');
  say('(A) S2C-5 direct inbound forks: ' + out.direct.pairs + ' (direct call, agent) pairs; '
    + out.direct.multiCidPairs + ' rang the SAME agent under more than one call id'
    + (out.direct.multiCidPairs ? ' (max ' + out.direct.maxCids + ' ids; ' + out.direct.multiCidSameStart
      + ' of those rang at the same second = a fork)' : '')
    + '. VERDICT: ' + (out.direct.multiCidPairs ? 'FORKS EXIST -- per-CALL_ID dedupe over-counts; report this.'
      : 'no forks -- the per-CALL_ID dedupe is safe.'));
  say('(B) S2C-1 answered inbound calls: ' + out.answer.calls + ' total; '
    + out.answer.calleeExtAnswer + ' carry an answer leg with the agent\'s extension as CALLEE (visible to the matchers); '
    + out.answer.onlyExternalCallee + ' only an answer leg whose CALLEE is an external number ('
    + out.answer.onlyExternalCalleeCallerExt + ' of them with an extension in CALLER); '
    + out.answer.other + ' neither.');
  // TT-1: does the DQE talk-time fallback reach those calls?
  say('    DQE talk (TT-1): ' + out.answer.onlyExternalCalleeTopLevelNamed + ' of the '
    + out.answer.onlyExternalCallee + ' carry that leg at the TOP level with a caller name -- the shape the DQE '
    + 'build now credits talk for. ' + (out.answer.onlyExternalCallee
      ? (out.answer.onlyExternalCalleeTopLevelNamed === out.answer.onlyExternalCallee
        ? 'VERDICT: all reached -- re-import the dates you report on (Operator State #56).'
        : (out.answer.onlyExternalCalleeTopLevelNamed
          ? 'VERDICT: partly reached -- the rest keep no talk; report the counts.'
          : 'VERDICT: none reached -- the fix changes nothing on this date; report this.'))
      : 'VERDICT: no such calls on this date.'));
  say('    answer-leg shapes (direction | callee | caller: legs): '
    + Object.keys(out.answer.shapes).sort().map(function (k) { return k + ': ' + out.answer.shapes[k]; }).join('; '));
  out.lines = lines;
  return out;
}

/** Menu/editor wrapper: previewCallLegShapes for a chosen date. */
function previewCallLegShapesForDate() {
  var arg = icPreviewDateArg_();
  if (arg.cancelled) return;
  var out = previewCallLegShapes(arg.dateIso);
  // A menu run's Logger output lands in the Executions log, which is hard to
  // find from the spreadsheet -- show the same counts-only lines in a dialog
  // too (copyable). No UI context (editor run) -> the log alone.
  try {
    var ui = SpreadsheetApp.getUi();
    ui.alert('Call-leg shapes',
      out ? out.lines.join('\n\n') : 'No Call_Legs sheet for that date (see the log).',
      ui.ButtonSet.OK);
  } catch (e) { /* editor run: the log has it */ }
}

/**
 * PURE core of previewCallLegShapes (unit-tested). `legs` = Call_Legs display
 * rows WITHOUT the header; `maps` = dcBuildExtMaps_ output. Returns counts only.
 */
function callLegShapeTally_(legs, maps) {
  var extToAgent = (maps && maps.extToAgent) || {};
  var queueExtSet = (maps && maps.queueExtSet) || new Set();
  var str = function (v) { return String(v == null ? '' : v).trim(); };
  var kind = function (v) {
    var d = icDigits_(v);
    if (!d) return 'blank';
    return d.length >= 10 ? 'external' : 'ext';
  };
  var groups = {};
  legs.forEach(function (r) {
    var own = str(r[IC_COL.CALL_ID]);
    if (!own) return;
    var parent = str(r[IC_COL.PARENT_CALL_ID]);
    var root = (parent && parent.toUpperCase() !== 'N/A') ? parent : own;
    (groups[root] = groups[root] || []).push(r);
  });

  // (A) direct inbound: roots with NO queue signal on any leg.
  var direct = { pairs: 0, multiCidPairs: 0, multiCidSameStart: 0, maxCids: 0 };
  Object.keys(groups).forEach(function (root) {
    var g = groups[root];
    var touchesQueue = g.some(function (l) {
      return icIsQueueName_(l[IC_COL.CALLEE_NAME]) || icIsQueueName_(l[IC_COL.CALLER_NAME])
        || queueExtSet.has(str(l[IC_COL.CALLER])) || queueExtSet.has(str(l[IC_COL.CALLEE]))
        || /CallQueue/i.test(str(l[13])) || /(A_Q_\w+|Backup CSR)/i.test(str(l[22]));
    });
    if (touchesQueue) return;
    var byAgent = {};
    g.forEach(function (l) {
      var dir = str(l[IC_COL.DIRECTION]);
      if (dir !== 'Incoming' && dir !== 'Internal') return;
      var agent = extToAgent[str(l[IC_COL.CALLEE])];
      if (!agent) return;
      var b = byAgent[agent.name] = byAgent[agent.name] || { cids: {}, starts: {} };
      var cid = str(l[IC_COL.CALL_ID]);
      b.cids[cid] = true;
      b.starts[cid] = str(l[IC_COL.START]);
    });
    Object.keys(byAgent).forEach(function (name) {
      var cids = Object.keys(byAgent[name].cids);
      direct.pairs++;
      if (cids.length > 1) {
        direct.multiCidPairs++;
        if (cids.length > direct.maxCids) direct.maxCids = cids.length;
        var starts = {};
        cids.forEach(function (c) { starts[byAgent[name].starts[c]] = true; });
        if (Object.keys(starts).length < cids.length) direct.multiCidSameStart++;
      }
    });
  });

  // (B) answered EXTERNAL inbound calls (the records the matchers index).
  var answer = { calls: 0, calleeExtAnswer: 0, onlyExternalCallee: 0, onlyExternalCalleeCallerExt: 0,
                 onlyExternalCalleeTopLevelNamed: 0, other: 0, shapes: {} };
  var records = buildInboundCallRecords_(legs);
  records.forEach(function (rec) {
    if (rec.isInternal || rec.disposition !== 'answered') return;
    var g = groups[rec.callId] || [];
    var ans = g.filter(function (l) {
      return str(l[IC_COL.ANSWERED]) === 'Answered' && icTimeToSec_(l[IC_COL.TALK]) > 0;
    });
    answer.calls++;
    var hasExtCallee = false, externalCallee = [], topNamed = false;
    ans.forEach(function (l) {
      var ck = kind(l[IC_COL.CALLEE]), rk = kind(l[IC_COL.CALLER]);
      var key = str(l[IC_COL.DIRECTION]) + ' | ' + ck + ' | ' + rk;
      answer.shapes[key] = (answer.shapes[key] || 0) + 1;
      if (ck === 'ext') hasExtCallee = true;
      else if (ck === 'external') {
        externalCallee.push(rk);
        // TT-1 (broad-scan 2026-11-24): the DQE build reads only TOP-LEVEL legs
        // (no parent call id) and matches the agent by NAME, so its S2C-1
        // fallback reaches this call only when the leg is top-level and names
        // a caller. Counted, never printed.
        var par = str(l[IC_COL.PARENT_CALL_ID]);
        if (rk === 'ext' && (!par || par.toUpperCase() === 'N/A') && str(l[IC_COL.CALLER_NAME])) topNamed = true;
      }
    });
    if (hasExtCallee) answer.calleeExtAnswer++;
    else if (externalCallee.length) {
      answer.onlyExternalCallee++;
      if (externalCallee.indexOf('ext') !== -1) answer.onlyExternalCalleeCallerExt++;
      if (topNamed) answer.onlyExternalCalleeTopLevelNamed++;
    } else answer.other++;
  });
  return { direct: direct, answer: answer };
}

// ── PC-1 (broad-scan 2026-10-01): rewrite STORED per-call agent names ────────
// The capture writers canonicalize agent names from now on (icCanonicalizeRecordAgents_);
// rows written before that (~400 days of rows, ~90 of journeys) still hold the
// RAW CDR name. This rewrites them to the roster-canonical name with the SAME
// canonicalizer. Run PREVIEW first; take a Neon backup (dashboard: Admin ->
// Health -> Back up now) before APPLY. Idempotent: a rewritten row no longer
// matches its raw name, so a re-run (or one cut short by the time budget)
// simply continues. Re-run it after adding an Agent Alias Override that
// renames a name already captured.
var PCR_TARGETS_ = [
  { table: 'outbound_calls', column: 'agent_name' },
  { table: 'inbound_calls',  column: 'first_agent' },
  { table: 'inbound_calls',  column: 'origin_agent' },
];
var PCR_JOURNEY_TABLES_ = ['inbound_calls', 'outbound_calls'];
var PCR_QUERY_TIMEOUT_S_ = 30;   // NTQ-2: the platform maximum

/** EDITOR-RUN, read-only: what rewritePerCallAgentNames() WOULD change. */
function previewPerCallAgentNameRewrite() { return perCallAgentRewrite_(false); }
/** EDITOR-RUN: rewrite stored raw agent names to roster-canonical (preview + backup first). */
function rewritePerCallAgentNames() {
  // RLG-1: the apply run is recorded in the Run Ledger (#72 on the Health page).
  var run = function () { return perCallAgentRewrite_(true); };
  return (typeof runLedgered_ === 'function') ? runLedgered_('rewritePerCallAgentNames', run) : run();
}

function perCallAgentRewrite_(apply) {
  var label = apply ? 'rewritePerCallAgentNames' : 'previewPerCallAgentNameRewrite';
  IC_AGENT_CANON_MEMO_ = null;
  var canon = icAgentCanonicalizer_();
  var conn = getReachableNeonConn_();
  if (!conn) throw new Error(label + ': Neon unreachable (NEON_* Script Properties set?).');
  var t0 = Date.now(), budget = icBackfillTimeLimitMs_();
  var out = { apply: !!apply, columns: [], journeys: [], stoppedAtBudget: false };
  var q = function (sql, binds) {
    var st = conn.prepareStatement(sql);
    try { st.setQueryTimeout(PCR_QUERY_TIMEOUT_S_); } catch (e) { /* best-effort */ }
    (binds || []).forEach(function (b, i) { st.setString(i + 1, b); });
    return st;
  };
  var distinct = function (sql) {
    var st = q(sql), rs = st.executeQuery(), vals = [], bytes = 0;
    while (rs.next()) { var v = rs.getString(1); if (v) { vals.push(v); bytes += v.length; } }
    rs.close(); st.close();
    if (typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(bytes, 'rewrite:agent-names');   // EG-1
    return vals;
  };
  var count = function (sql, binds) {
    var st = q(sql, binds), rs = st.executeQuery(), n = rs.next() ? Number(rs.getString(1)) || 0 : 0;
    rs.close(); st.close();
    return n;
  };
  var pairsFor = function (names) {
    var pairs = [];
    names.forEach(function (raw) {
      var c = canon(raw);
      if (c && c !== raw) pairs.push({ raw: raw, canonical: String(c).slice(0, IC_JOURNEY_NAME_MAX) });
    });
    return pairs;
  };
  var overBudget = function () {
    if (Date.now() - t0 <= budget) return false;
    out.stoppedAtBudget = true;
    return true;
  };
  try {
    conn.setAutoCommit(true);   // each statement stands alone: an interrupted run keeps what it did
    // 1. The scalar name columns.
    for (var ti = 0; ti < PCR_TARGETS_.length && !out.stoppedAtBudget; ti++) {
      var tg = PCR_TARGETS_[ti];
      var pairs = pairsFor(distinct('SELECT DISTINCT ' + tg.column + ' FROM ' + tg.table
        + ' WHERE ' + tg.column + ' IS NOT NULL'));
      for (var pi = 0; pi < pairs.length; pi++) {
        if (overBudget()) break;
        var p = pairs[pi], n;
        if (apply) {
          // TOOL-1: every PCR target table has updated_at; bumping it lets the
          // cdr-report export tabs pick the rewritten dates up.
          var up = q('UPDATE ' + tg.table + ' SET ' + tg.column + ' = ?, updated_at = now() WHERE ' + tg.column + ' = ?', [p.canonical, p.raw]);
          n = up.executeUpdate(); up.close();
        } else {
          n = count('SELECT count(*)::text FROM ' + tg.table + ' WHERE ' + tg.column + ' = ?', [p.raw]);
        }
        out.columns.push({ table: tg.table, column: tg.column, raw: p.raw, canonical: p.canonical, rows: n });
      }
    }
    // 2. The journey JSON (agent legs only -- queue legs keep their names).
    for (var ji = 0; ji < PCR_JOURNEY_TABLES_.length && !out.stoppedAtBudget; ji++) {
      var tbl = PCR_JOURNEY_TABLES_[ji];
      var jpairs = pairsFor(distinct("SELECT DISTINCT e->>'name' FROM " + tbl + ' c, '
        + "jsonb_array_elements(c.journey::jsonb) e WHERE c.journey IS NOT NULL AND c.journey <> '' "
        + "AND coalesce(e->>'kind', '') <> 'queue'"));
      for (var jp = 0; jp < jpairs.length; jp++) {
        if (overBudget()) break;
        var jpair = jpairs[jp], jn;
        var has = "c.journey IS NOT NULL AND c.journey <> '' AND c.journey::jsonb @> jsonb_build_array(jsonb_build_object('name', ?::text))";
        if (apply) {
          var ju = q('UPDATE ' + tbl + ' c SET journey = ('
            + "SELECT jsonb_agg(CASE WHEN x.e->>'name' = ? AND coalesce(x.e->>'kind', '') <> 'queue' "
            + "THEN jsonb_set(x.e, '{name}', to_jsonb(?::text)) ELSE x.e END ORDER BY x.ord) "
            + 'FROM jsonb_array_elements(c.journey::jsonb) WITH ORDINALITY AS x(e, ord))::text, '
            + 'updated_at = now() '   // TOOL-1: the export tabs re-read rewritten dates
            + 'WHERE ' + has, [jpair.raw, jpair.canonical, jpair.raw]);
          jn = ju.executeUpdate(); ju.close();
        } else {
          jn = count('SELECT count(*)::text FROM ' + tbl + ' c WHERE ' + has, [jpair.raw]);
        }
        out.journeys.push({ table: tbl, raw: jpair.raw, canonical: jpair.canonical, rows: jn });
      }
    }
  } finally {
    try { conn.close(); } catch (ce) {}
  }
  var total = out.columns.concat(out.journeys).reduce(function (a, r) { return a + (r.rows || 0); }, 0);
  Logger.log(label + ': ' + (apply ? 'rewrote ' : 'would rewrite ') + total + ' row-field(s) across '
    + (out.columns.length + out.journeys.length) + ' raw->canonical pair(s)'
    + (out.stoppedAtBudget ? ' -- STOPPED at the time budget; run it again to continue' : '') + '.');
  out.columns.concat(out.journeys).forEach(function (r) {
    Logger.log('  ' + r.table + (r.column ? '.' + r.column : '.journey') + ': "' + r.raw + '" -> "'
      + r.canonical + '" (' + r.rows + ' row' + (r.rows === 1 ? '' : 's') + ')');
  });
  return out;
}

/**
 * IXT-1 / OXT-1 (owner 2026-10-27; Operator State #84): READ-ONLY. Over the
 * held Call_Legs_* tabs (`dateIso` = one date, 'all' = every held date, blank =
 * the latest), for BOTH captures -- inbound (IXT-1) and outbound (OXT-1) -- how
 * many captured calls gain a transfer / consult to a person on their journey:
 * linked through Transfer To Call ID, timing-only attempts (and how many calls
 * get 1 / 2 / 3+ of them, and how long the call had been connected when each
 * came -- the long-hold risk), ambiguous skips (of which: the agent live on an
 * inbound AND an outbound call at once), and internal dials left out because
 * the group also reached an outside number. Same builders as the capture; call
 * ids only, never a number. Writes nothing.
 */
function diagnosePersonTransfers(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = [];
  ss.getSheets().forEach(function (s) {
    var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
    if (m) sheets.push({ iso: m[1], sheet: s });
  });
  sheets.sort(function (a, b) { return a.iso < b.iso ? -1 : 1; });
  if (dateIso && dateIso !== 'all') sheets = sheets.filter(function (x) { return x.iso === dateIso; });
  else if (!dateIso) sheets = sheets.slice(-1);
  if (!sheets.length) { Logger.log('[ixt] no Call_Legs sheet for %s.', dateIso || '(latest)'); return null; }
  try { if (typeof icResetConfigMemos_ === 'function') icResetConfigMemos_(); } catch (e0) {}
  try { if (typeof icLoadConfiguredQueueNames_ === 'function') icLoadConfiguredQueueNames_(); } catch (e1) {}
  var total = { inbound: icIxtFoldStats_(null, null), outbound: icIxtFoldStats_(null, null) };
  var t0 = Date.now();
  for (var i = 0; i < sheets.length; i++) {
    if (Date.now() - t0 > 4 * 60 * 1000) { Logger.log('[ixt] stopped at the 4-minute budget before %s.', sheets[i].iso); break; }
    var grid = sheets[i].sheet.getDataRange().getDisplayValues();
    grid.shift();
    var st = {}, so = {};
    var inCaptured = buildInboundCallRecords_(grid, { ixtStats: st }).filter(function (r) { return !r.isInternal; }).length;
    var obCaptured = (typeof buildOutboundCallRecords_ === 'function')
      ? buildOutboundCallRecords_(grid, { ixtStats: so }).length : 0;
    Logger.log('[ixt] %s inbound: %s', sheets[i].iso, icIxtStatsLine_(st, inCaptured));
    Logger.log('[ixt] %s outbound: %s', sheets[i].iso, icIxtStatsLine_(so, obCaptured));
    total.inbound = icIxtFoldStats_(total.inbound, st, inCaptured);
    total.outbound = icIxtFoldStats_(total.outbound, so, obCaptured);
  }
  ['inbound', 'outbound'].forEach(function (k) {
    var t = total[k];
    Logger.log('[ixt] TOTAL %s over %s date(s): %s', k, String(t.days), icIxtStatsLine_(t, t.captured));
    if (t.samples.linked.length) Logger.log('[ixt]   %s linked e.g. (call <- internal call): %s', k, t.samples.linked.join('; '));
    if (t.samples.timing.length) Logger.log('[ixt]   %s timing-only e.g. (call <- internal call): %s', k, t.samples.timing.join('; '));
  });
  return total;
}

/** Editor-run: every held date (the Run picker can't pass 'all'). */
function diagnosePersonTransfersAllDates() { return diagnosePersonTransfers('all'); }

// ---- HOH-0 (owner 2026-10-28): is "hung up on hold" a hang-up? -------------
// A captured call is flagged abandoned_on_hold when ANY of the caller's legs
// carries 8x8's Caller Disconnect On Hold = TRUE. The owner's 10/19 call was
// flagged although the caller then talked to the CSR agent for 4:26: the only
// hold was on the TRANSFERRING agent's leg, so the flag most likely marks the
// caller leaving that leg during the transfer. This READ-ONLY pass sizes it:
// for every flagged call, where does its (last) flagged leg sit?
//   final           -- nothing of the call outlasts the flagged leg: a real
//                      hang-up while on hold;
//   answeredAfter   -- someone answered and talked to the caller after it
//                      (the transfer side effect);
//   unansweredAfter -- the call went on (a queue, a ring) but nobody answered
//                      (the caller hung up in the NEXT step, not on hold).
// HOH-0b (owner's first run, 2026-10-29: 135 of 135 read `final`, the 10/19
// call included): a WARM transfer continues under ANOTHER Call ID -- the one
// the transferring leg names in Transfer To Call ID (col P), where the
// colleague's Outgoing leg to the caller's number is the hand-over (the owner's
// 10/22 legs). Grouping by Parent Call ID cannot see it, so the pass now
// follows col P (chained, IC_HOH_LINK_DEPTH_ hops) and reads a hand-over leg
// there that outlasts the flag as `answeredAfter` / `unansweredAfter`, and
// says per class how many were decided through a link. Two direct signals on
// the flagged leg itself ride along: col P set, and Cause = Transfer.
var IC_HOH_SLACK_MS_ = 2000;
var IC_HOH_LINK_DEPTH_ = 3;

/**
 * PURE. The HOH-0 shape of one call's legs, or null when no caller leg is flagged.
 * `opts.linked` (HOH-0b): the legs of the calls reachable through col P;
 * `opts.callerNumber`: the caller's number (icExternalNumber_ form), which
 * picks the hand-over legs there (never logged).
 */
function icHoldHangupShape_(legs, opts) {
  opts = opts || {};
  var dir = function (l) { return String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim(); };
  var stop = function (l) { var t = icParseTs_(l[IC_COL.STOP]); return isNaN(t) ? -Infinity : t; };
  var cell = function (v) { var x = String(v == null ? '' : v).trim(); return (!x || x.toUpperCase() === 'N/A') ? '' : x; };
  var flagged = (legs || []).filter(function (l) { return dir(l) === 'Incoming' && icIsTrue_(l[IC_COL.CALLER_DISC_ON_HOLD]); });
  if (!flagged.length) return null;
  var f = flagged.reduce(function (a, b) { return stop(b) > stop(a) ? b : a; });
  var fStop = stop(f);
  var after = legs.filter(function (l) {
    return l !== f && !icIsRecordingLeg_(l) && stop(l) > fStop + IC_HOH_SLACK_MS_;
  });
  var answered = function (l) {
    return icTimeToSec_(l[IC_COL.TALK]) > 0
      && String(l[IC_COL.ANSWERED] == null ? '' : l[IC_COL.ANSWERED]).trim() === 'Answered';
  };
  // A hand-over leg in a linked call: the caller's own number on an Outgoing
  // (colleague -> caller) or Incoming leg. A colleague-to-colleague leg there
  // is the consult, not the caller, so it never counts.
  var cn = opts.callerNumber || null;
  var linkedAfter = !cn ? [] : (opts.linked || []).filter(function (l) {
    if (icIsRecordingLeg_(l) || stop(l) <= fStop + IC_HOH_SLACK_MS_) return false;
    var d = dir(l);
    return (d === 'Outgoing' && icExternalNumber_(l[IC_COL.CALLEE]) === cn)
      || (d === 'Incoming' && icExternalNumber_(l[IC_COL.CALLER]) === cn);
  });
  var cls = after.some(answered) ? 'answeredAfter'
    : (linkedAfter.some(answered) ? 'answeredAfter'
      : ((after.length || linkedAfter.length) ? 'unansweredAfter' : 'final'));
  return {
    cls: cls,
    viaLink: cls !== 'final' && !(cls === 'answeredAfter' ? after.some(answered) : after.length),
    linked: (opts.linked || []).length > 0,
    flaggedLegHeld: icTimeToSec_(f[IC_COL.CALLEE_HOLD_DURATION]) > 0,
    flaggedLegAnswered: answered(f),
    flaggedLegTransferTo: !!cell(f[IC_COL.TRANSFER_TO]),
    flaggedLegCauseTransfer: String(f[IC_COL.CAUSE] == null ? '' : f[IC_COL.CAUSE]).trim() === 'Transfer',
    flaggedLegs: flagged.length
  };
}

/**
 * PURE (HOH-0b). The legs of every call reachable from `root`'s group through
 * col P (Transfer To Call ID), chained up to IC_HOH_LINK_DEPTH_ hops; `rootOf`
 * maps a call id to its group root (icGroupLegsByRoot_'s keys).
 */
function icHoldHangupLinkedLegs_(groups, rootOf, root) {
  var seen = {}; seen[root] = true;
  var out = [], frontier = [root];
  for (var hop = 0; hop < IC_HOH_LINK_DEPTH_ && frontier.length; hop++) {
    var next = [];
    frontier.forEach(function (r) {
      (groups[r] || []).forEach(function (l) {
        var t = String(l[IC_COL.TRANSFER_TO] == null ? '' : l[IC_COL.TRANSFER_TO]).trim();
        if (!t || t.toUpperCase() === 'N/A') return;
        var tr = rootOf[t] || t;
        if (seen[tr] || !groups[tr]) return;
        seen[tr] = true;
        next.push(tr);
        out.push.apply(out, groups[tr]);
      });
    });
    frontier = next;
  }
  return out;
}

/** PURE. Folds one call's shape into a stats object (HOH-0's per-date and TOTAL rows). */
function icHoldHangupFold_(st, shape, rec) {
  st.flagged = (st.flagged || 0) + 1;
  st.byClass = st.byClass || { final: 0, answeredAfter: 0, unansweredAfter: 0 };
  st.byClass[shape.cls]++;
  st.byDisp = st.byDisp || {};
  var k = shape.cls + ':' + ((rec && rec.disposition) || 'unknown');
  st.byDisp[k] = (st.byDisp[k] || 0) + 1;
  if (shape.flaggedLegHeld) st.flaggedLegHeld = (st.flaggedLegHeld || 0) + 1;
  if (shape.linked) st.linkedCalls = (st.linkedCalls || 0) + 1;
  if (shape.viaLink) { st.viaLink = st.viaLink || {}; st.viaLink[shape.cls] = (st.viaLink[shape.cls] || 0) + 1; }
  if (shape.flaggedLegTransferTo) st.flaggedLegTransferTo = (st.flaggedLegTransferTo || 0) + 1;
  if (shape.flaggedLegCauseTransfer) st.flaggedLegCauseTransfer = (st.flaggedLegCauseTransfer || 0) + 1;
  st.samples = st.samples || { final: [], answeredAfter: [], unansweredAfter: [] };
  if (rec && rec.callId && st.samples[shape.cls].length < 5) st.samples[shape.cls].push(rec.callId);
  return st;
}

/**
 * HOH-0 (owner 2026-10-28): READ-ONLY. Over the held Call_Legs_* tabs
 * (`dateIso` = one date, 'all' = every held date, blank = the latest), every
 * captured EXTERNAL call flagged "hung up on hold", sorted by where its flagged
 * leg sits (final / answered after / unanswered after), with the dispositions
 * and call-id samples to check in Caller Lookup. Call ids only, never a number.
 * Writes nothing.
 */
function diagnoseHoldHangups(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = [];
  ss.getSheets().forEach(function (s) {
    var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
    if (m) sheets.push({ iso: m[1], sheet: s });
  });
  sheets.sort(function (a, b) { return a.iso < b.iso ? -1 : 1; });
  if (dateIso && dateIso !== 'all') sheets = sheets.filter(function (x) { return x.iso === dateIso; });
  else if (!dateIso) sheets = sheets.slice(-1);
  if (!sheets.length) { Logger.log('[hoh] no Call_Legs sheet for %s.', dateIso || '(latest)'); return null; }
  try { if (typeof icResetConfigMemos_ === 'function') icResetConfigMemos_(); } catch (e0) {}
  try { if (typeof icLoadConfiguredQueueNames_ === 'function') icLoadConfiguredQueueNames_(); } catch (e1) {}
  var total = { days: 0, captured: 0 };
  var t0 = Date.now();
  for (var i = 0; i < sheets.length; i++) {
    if (Date.now() - t0 > 4 * 60 * 1000) { Logger.log('[hoh] stopped at the 4-minute budget before %s.', sheets[i].iso); break; }
    var grid = sheets[i].sheet.getDataRange().getDisplayValues();
    grid.shift();
    var st = icHoldHangupsForGrid_(grid);
    Logger.log('[hoh] %s: %s', sheets[i].iso, icHoldHangupLine_(st));
    total.days++;
    total.captured += st.captured;
    ['flagged', 'flaggedLegHeld', 'answeredFlagged', 'linkedCalls', 'flaggedLegTransferTo', 'flaggedLegCauseTransfer']
      .forEach(function (k) { total[k] = (total[k] || 0) + (st[k] || 0); });
    total.viaLink = total.viaLink || {};
    Object.keys(st.viaLink || {}).forEach(function (k) { total.viaLink[k] = (total.viaLink[k] || 0) + st.viaLink[k]; });
    total.byClass = total.byClass || { final: 0, answeredAfter: 0, unansweredAfter: 0 };
    Object.keys(st.byClass || {}).forEach(function (k) { total.byClass[k] += st.byClass[k]; });
    total.byDisp = total.byDisp || {};
    Object.keys(st.byDisp || {}).forEach(function (k) { total.byDisp[k] = (total.byDisp[k] || 0) + st.byDisp[k]; });
    total.samples = total.samples || { final: [], answeredAfter: [], unansweredAfter: [] };
    Object.keys(st.samples || {}).forEach(function (k) {
      st.samples[k].forEach(function (id) { if (total.samples[k].length < 5) total.samples[k].push(id); });
    });
  }
  Logger.log('[hoh] TOTAL over %s date(s): %s', String(total.days), icHoldHangupLine_(total));
  Object.keys(total.byDisp || {}).sort().forEach(function (k) {
    Logger.log('[hoh]   %s: %s', k.replace(':', ' / '), String(total.byDisp[k]));
  });
  ['final', 'answeredAfter', 'unansweredAfter'].forEach(function (k) {
    if (total.samples && total.samples[k].length) Logger.log('[hoh]   %s e.g.: %s', k, total.samples[k].join(', '));
  });
  return total;
}

/** Editor-run: every held date (the Run picker can't pass 'all'). */
function diagnoseHoldHangupsAllDates() { return diagnoseHoldHangups('all'); }

// ---- NX-0 (owner 2026-10-29): are the outside-number legs real? -----------
// The path's "N." bubble was a leg whose CALLEE is an outside number with an
// N/A name (NX-1 relabels it). The owner suspects an 8x8 artifact rather than a
// real step. This READ-ONLY pass sorts every such leg on a captured outside
// inbound call:
//   otherNumber -- the number is NOT the caller's: a real forward out;
//   mirror      -- to the caller's own number and overlapping the SAME
//                  agent's answer leg (their Incoming leg from the caller):
//                  a second record of one conversation;
//   carrier     -- to the caller, lasting to the call's end while ANOTHER
//                  agent's answer starts inside it (the warm-transfer shape
//                  of the owner's 10/22 call): it spans other people's talk;
//   alone       -- to the caller with neither: the only record of that talk.
// Plus what each one decides today: the call counts as answered only through
// it (onlyAnswer), and its Departments value is the call's final department
// (decidesDept). Call ids only, never a number. Writes nothing.

/** PURE. The NX-0 reading of one outside-number leg `l` of a group. */
function icOutsideLegShape_(l, g, ctx) {
  var dir = function (x) { return String(x[IC_COL.DIRECTION] == null ? '' : x[IC_COL.DIRECTION]).trim(); };
  var ms = function (v) { var t = icParseTs_(v); return isNaN(t) ? NaN : t; };
  var answered = function (x) {
    return icTimeToSec_(x[IC_COL.TALK]) > 0
      && String(x[IC_COL.ANSWERED] == null ? '' : x[IC_COL.ANSWERED]).trim() === 'Answered';
  };
  var name = String(l[IC_COL.CALLEE_NAME] == null ? '' : l[IC_COL.CALLEE_NAME]).trim();
  var toCaller = !!(ctx.callerNumber && icExternalNumber_(l[IC_COL.CALLEE]) === ctx.callerNumber);
  var fromExt = icDigits_(l[IC_COL.CALLER]);
  var fromAgent = icIsBareExt_(l[IC_COL.CALLER]);
  var s0 = ms(l[IC_COL.START]), s1 = ms(l[IC_COL.STOP]);
  var others = g.filter(function (x) { return x !== l && !icIsRecordingLeg_(x); });
  var mirror = toCaller && fromAgent && others.some(function (x) {
    if (dir(x) !== 'Incoming' || !answered(x) || icDigits_(x[IC_COL.CALLEE]) !== fromExt) return false;
    var a0 = ms(x[IC_COL.START]), a1 = ms(x[IC_COL.STOP]);
    return !isNaN(a0) && !isNaN(a1) && !isNaN(s0) && !isNaN(s1) && a0 <= s1 && s0 <= a1;
  });
  var lastStop = -Infinity;
  others.concat([l]).forEach(function (x) { var t = ms(x[IC_COL.STOP]); if (!isNaN(t) && t > lastStop) lastStop = t; });
  var carrier = toCaller && !isNaN(s1) && s1 >= lastStop - IC_HOH_SLACK_MS_ && others.some(function (x) {
    if (!answered(x) || dir(x) === 'Outgoing') return false;
    if (icDigits_(x[IC_COL.CALLEE]) === fromExt) return false;
    var a0 = ms(x[IC_COL.START]);
    return !isNaN(a0) && a0 > s0 + IC_HOH_SLACK_MS_ && a0 < s1;
  });
  var sip = String(l[IC_COL.SIP_CALL_ID] == null ? '' : l[IC_COL.SIP_CALL_ID]).trim();
  return {
    cls: !toCaller ? 'otherNumber' : (mirror ? 'mirror' : (carrier ? 'carrier' : 'alone')),
    dir: dir(l) || '?',
    answered: answered(l),
    blankName: !name || name.toUpperCase() === 'N/A',
    fromAgent: fromAgent,
    xferTarget: !!ctx.xferTarget,
    sharedSip: !!sip && sip.toUpperCase() !== 'N/A' && others.some(function (x) {
      return String(x[IC_COL.SIP_CALL_ID] == null ? '' : x[IC_COL.SIP_CALL_ID]).trim() === sip;
    }),
    onlyAnswer: answered(l) && !others.some(answered),
    decidesDept: ctx.deptLeg === l
  };
}

/** PURE over one grid (testable): every outside-number leg of the captured outside calls. */
function icOutsideLegsForGrid_(grid) {
  var recs = buildInboundCallRecords_(grid).filter(function (r) { return !r.isInternal; });
  var groups = icGroupLegsByRoot_(grid);
  var rootOf = {}, named = {};
  Object.keys(groups).forEach(function (root) {
    groups[root].forEach(function (l) {
      var own = String(l[IC_COL.CALL_ID] == null ? '' : l[IC_COL.CALL_ID]).trim();
      if (own) rootOf[own] = root;
    });
  });
  Object.keys(groups).forEach(function (root) {
    groups[root].forEach(function (l) {
      var t = String(l[IC_COL.TRANSFER_TO] == null ? '' : l[IC_COL.TRANSFER_TO]).trim();
      if (t && t.toUpperCase() !== 'N/A' && (rootOf[t] || t) !== root) named[rootOf[t] || t] = true;
    });
  });
  // NX-0b: the agent's OUTBOUND calls (groups with no Incoming leg), keyed on
  // the dialling extension + the number dialled, for the click-to-dial test.
  var obIndex = {};
  Object.keys(groups).forEach(function (root) {
    var g0 = groups[root];
    if (g0.some(icIsCallerIncoming_)) return;
    g0.forEach(function (l) {
      if (String(l[IC_COL.DIRECTION] == null ? '' : l[IC_COL.DIRECTION]).trim() !== 'Outgoing') return;
      var num = icExternalNumber_(l[IC_COL.CALLEE]), t = icParseTs_(l[IC_COL.START]);
      if (!num || isNaN(t)) return;
      var k = icDigits_(l[IC_COL.CALLER]) + '|' + num;
      (obIndex[k] = obIndex[k] || []).push(t);
    });
  });
  var st = { captured: recs.length, calls: 0, legs: 0, answered: 0, blankName: 0, byClass: {}, byDir: {},
             fromAgent: 0, xferTarget: 0, sharedSip: 0, onlyAnswer: 0, decidesDept: 0, shapes: {},
             samples: { otherNumber: [], mirror: [], carrier: [], alone: [] },
             alone: icOutsideAloneStats_() };
  recs.forEach(function (r) {
    var g = (groups[r.callId] || []).slice().sort(function (a, b) {
      return ((icParseTs_(a[IC_COL.START]) || 0) - (icParseTs_(b[IC_COL.START]) || 0))
        || ((Number(a[IC_COL.LEG_ID]) || 0) - (Number(b[IC_COL.LEG_ID]) || 0));
    });
    // The capture's final-department leg: the first answered talk leg with a Departments value.
    var deptLeg = null;
    for (var i = 0; i < g.length && !deptLeg; i++) {
      var dep = String(g[i][IC_COL.DEPARTMENTS] == null ? '' : g[i][IC_COL.DEPARTMENTS]).trim();
      if (icTimeToSec_(g[i][IC_COL.TALK]) > 0 && String(g[i][IC_COL.ANSWERED]).trim() === 'Answered'
          && dep && dep.toUpperCase() !== 'N/A') deptLeg = g[i];
    }
    var hit = false;
    g.forEach(function (l) {
      if (icIsRecordingLeg_(l) || icIsQueueName_(l[IC_COL.CALLEE_NAME]) || !icExternalNumber_(l[IC_COL.CALLEE])) return;
      var sh = icOutsideLegShape_(l, g, { callerNumber: r.callerNumber, xferTarget: !!named[r.callId], deptLeg: deptLeg });
      hit = true;
      st.legs++;
      st.byClass[sh.cls] = (st.byClass[sh.cls] || 0) + 1;
      st.byDir[sh.dir] = (st.byDir[sh.dir] || 0) + 1;
      ['answered', 'blankName', 'fromAgent', 'xferTarget', 'sharedSip', 'onlyAnswer', 'decidesDept'].forEach(function (k) {
        if (sh[k]) st[k]++;
      });
      var key = sh.dir + ' / ' + sh.cls + (sh.xferTarget ? ' / transfer target' : '') + (sh.answered ? '' : ' / unanswered');
      st.shapes[key] = (st.shapes[key] || 0) + 1;
      if (st.samples[sh.cls].length < 5 && st.samples[sh.cls].indexOf(r.callId) === -1) st.samples[sh.cls].push(r.callId);
      if (sh.cls === 'alone') icOutsideAloneFold_(st.alone, icOutsideAloneShape_(l, g, obIndex, r.callerNumber), r.callId);
    });
    if (hit) st.calls++;
  });
  return st;
}

// NX-0b (owner 2026-10-30): the owner's sample 1783985223405 was an "inbound"
// call with no wait whose only step was the agent's 1-second leg to the
// caller -- and the same agent's 1:55 OUTBOUND call to that number started 5 s
// later. That is the click-to-dial shape: 8x8 rings the agent's own phone with
// the customer's number as caller id, then dials out, and the capture reads the
// first part as an inbound call from the customer. For every `alone` leg:
//   clickToDial      -- the caller never went through a menu or a queue, and
//                       the same agent's outbound call to that number starts
//                       within IC_NX_OB_WINDOW_MS_ of the leg;
//   ringBackOnly     -- no menu / queue, and no such outbound call;
//   afterRealInbound -- the caller DID go through a menu or a queue (a real
//                       inbound call, then the agent's leg to the caller).
// Plus the gap to that outbound call and the leg's own talk time.
var IC_NX_OB_WINDOW_MS_ = 120000;

/** PURE. A fresh NX-0b stats object. */
function icOutsideAloneStats_() {
  return { legs: 0, byVerdict: { clickToDial: 0, ringBackOnly: 0, afterRealInbound: 0 }, followedByOutbound: 0,
           gap: { '10s or less': 0, '11-60s': 0, '61-120s': 0 }, talk: { none: 0, '1-5s': 0, '6-59s': 0, '60s+': 0 },
           samples: { clickToDial: [], ringBackOnly: [], afterRealInbound: [] } };
}

/** PURE. The NX-0b reading of one `alone` leg. */
function icOutsideAloneShape_(l, g, obIndex, callerNumber) {
  var dir = function (x) { return String(x[IC_COL.DIRECTION] == null ? '' : x[IC_COL.DIRECTION]).trim(); };
  var ext = icDigits_(l[IC_COL.CALLER]);
  var s0 = icParseTs_(l[IC_COL.START]), s1 = icParseTs_(l[IC_COL.STOP]);
  if (isNaN(s1)) s1 = s0;
  // A menu or a queue on the caller's side: an Incoming leg to anything but this agent's own phone.
  var viaMenu = g.some(function (x) {
    return x !== l && !icIsRecordingLeg_(x) && dir(x) === 'Incoming' && icDigits_(x[IC_COL.CALLEE]) !== ext;
  });
  var gapMs = null;
  (obIndex[ext + '|' + (callerNumber || '')] || []).forEach(function (t) {
    if (isNaN(s0) || t < s0 - 5000 || t > s1 + IC_NX_OB_WINDOW_MS_) return;
    var gap = Math.max(0, t - s1);
    if (gapMs === null || gap < gapMs) gapMs = gap;
  });
  var talk = icTimeToSec_(l[IC_COL.TALK]);
  return {
    verdict: viaMenu ? 'afterRealInbound' : (gapMs !== null ? 'clickToDial' : 'ringBackOnly'),
    followed: gapMs !== null,
    gap: gapMs === null ? null : (gapMs <= 10000 ? '10s or less' : (gapMs <= 60000 ? '11-60s' : '61-120s')),
    talk: talk <= 0 ? 'none' : (talk <= 5 ? '1-5s' : (talk < 60 ? '6-59s' : '60s+'))
  };
}

/** PURE. Folds one NX-0b reading. */
function icOutsideAloneFold_(st, sh, callId) {
  st.legs++;
  st.byVerdict[sh.verdict]++;
  if (sh.followed) { st.followedByOutbound++; st.gap[sh.gap]++; }
  st.talk[sh.talk]++;
  if (callId && st.samples[sh.verdict].length < 5 && st.samples[sh.verdict].indexOf(callId) === -1) st.samples[sh.verdict].push(callId);
  return st;
}

/** PURE. NX-0b's log line. */
function icOutsideAloneLine_(a) {
  var n = function (v) { return String(Math.round(Number(v) || 0)); };
  var v = a.byVerdict || {}, g = a.gap || {}, t = a.talk || {};
  return n(a.legs) + ' legs that were the only record of talk with the caller -- click-to-dial (no menu or queue, then the same agent\'s outbound call to that number) '
    + n(v.clickToDial) + ', no menu or queue and no outbound call after ' + n(v.ringBackOnly)
    + ', after a real inbound call (through a menu or queue) ' + n(v.afterRealInbound)
    + '; followed by the same agent\'s outbound call to that number ' + n(a.followedByOutbound)
    + ' (' + Object.keys(g).map(function (k) { return k + ' ' + n(g[k]); }).join(', ') + ' after the leg ended)'
    + '; the leg\'s own talk -- ' + Object.keys(t).map(function (k) { return k + ' ' + n(t[k]); }).join(', ');
}

/** PURE. NX-0's log line. */
function icOutsideLegLine_(st) {
  var c = st.byClass || {};
  var n = function (v) { return String(Math.round(Number(v) || 0)); };
  return n(st.captured) + ' captured outside calls; ' + n(st.calls) + ' carry a leg to an outside number (' + n(st.legs)
    + ' legs, ' + n(st.answered) + ' answered, ' + n(st.blankName) + ' with a blank name) -- a second record of the agent\'s own answer '
    + n(c.mirror) + ', spanning a warm transfer to the end ' + n(c.carrier) + ', the only record of that talk ' + n(c.alone)
    + ', a different outside number ' + n(c.otherNumber) + '; from an agent extension ' + n(st.fromAgent)
    + ', on a transfer-target call ' + n(st.xferTarget) + ', sharing a SIP id with another leg ' + n(st.sharedSip)
    + '; the call counts as answered ONLY through it ' + n(st.onlyAnswer) + ', it sets the call\'s final department ' + n(st.decidesDept);
}

/**
 * NX-0 (owner 2026-10-29): READ-ONLY. Over the held Call_Legs_* tabs
 * (`dateIso` = one date, 'all' = every held date, blank = the latest): every
 * leg to an outside number on a captured outside inbound call, sorted into
 * mirror / carrier / alone / otherNumber, with directions, the shapes and
 * call-id samples for Caller Lookup. Writes nothing; call ids only.
 */
function diagnoseOutsideNumberLegs(dateIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = [];
  ss.getSheets().forEach(function (s) {
    var m = s.getName().match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i);
    if (m) sheets.push({ iso: m[1], sheet: s });
  });
  sheets.sort(function (a, b) { return a.iso < b.iso ? -1 : 1; });
  if (dateIso && dateIso !== 'all') sheets = sheets.filter(function (x) { return x.iso === dateIso; });
  else if (!dateIso) sheets = sheets.slice(-1);
  if (!sheets.length) { Logger.log('[nx] no Call_Legs sheet for %s.', dateIso || '(latest)'); return null; }
  try { if (typeof icResetConfigMemos_ === 'function') icResetConfigMemos_(); } catch (e0) {}
  try { if (typeof icLoadConfiguredQueueNames_ === 'function') icLoadConfiguredQueueNames_(); } catch (e1) {}
  var total = { days: 0, byClass: {}, byDir: {}, shapes: {}, samples: { otherNumber: [], mirror: [], carrier: [], alone: [] },
                alone: icOutsideAloneStats_() };
  var sums = ['captured', 'calls', 'legs', 'answered', 'blankName', 'fromAgent', 'xferTarget', 'sharedSip', 'onlyAnswer', 'decidesDept'];
  var t0 = Date.now();
  for (var i = 0; i < sheets.length; i++) {
    if (Date.now() - t0 > 4 * 60 * 1000) { Logger.log('[nx] stopped at the 4-minute budget before %s.', sheets[i].iso); break; }
    var grid = sheets[i].sheet.getDataRange().getDisplayValues();
    grid.shift();
    var st = icOutsideLegsForGrid_(grid);
    Logger.log('[nx] %s: %s', sheets[i].iso, icOutsideLegLine_(st));
    Logger.log('[nx]   %s: %s', sheets[i].iso, icOutsideAloneLine_(st.alone));
    total.days++;
    total.alone.legs += st.alone.legs;
    total.alone.followedByOutbound += st.alone.followedByOutbound;
    ['byVerdict', 'gap', 'talk'].forEach(function (k) {
      Object.keys(st.alone[k]).forEach(function (x) { total.alone[k][x] += st.alone[k][x]; });
    });
    Object.keys(st.alone.samples).forEach(function (k) {
      st.alone.samples[k].forEach(function (id) { if (total.alone.samples[k].length < 5) total.alone.samples[k].push(id); });
    });
    sums.forEach(function (k) { total[k] = (total[k] || 0) + (st[k] || 0); });
    ['byClass', 'byDir', 'shapes'].forEach(function (k) {
      Object.keys(st[k]).forEach(function (x) { total[k][x] = (total[k][x] || 0) + st[k][x]; });
    });
    Object.keys(st.samples).forEach(function (k) {
      st.samples[k].forEach(function (id) { if (total.samples[k].length < 5) total.samples[k].push(id); });
    });
  }
  Logger.log('[nx] TOTAL over %s date(s): %s', String(total.days), icOutsideLegLine_(total));
  Logger.log('[nx]   by direction: %s', icTopCounts_(total.byDir, 6).join('; '));
  Logger.log('[nx]   shapes: %s', icTopCounts_(total.shapes, 10).join('; '));
  ['mirror', 'carrier', 'alone', 'otherNumber'].forEach(function (k) {
    if (total.samples[k].length) Logger.log('[nx]   %s e.g.: %s', k, total.samples[k].join(', '));
  });
  Logger.log('[nx] NX-0b TOTAL: %s', icOutsideAloneLine_(total.alone));
  ['clickToDial', 'ringBackOnly', 'afterRealInbound'].forEach(function (k) {
    if (total.alone.samples[k].length) Logger.log('[nx]   %s e.g.: %s', k, total.alone.samples[k].join(', '));
  });
  return total;
}

/** Editor-run: every held date (the Run picker can't pass 'all'). */
function diagnoseOutsideNumberLegsAllDates() { return diagnoseOutsideNumberLegs('all'); }

/** PURE. Top-N "key: n" of a count map (the twin of transferFilter.js tfTopCounts_). */
function icTopCounts_(map, n) {
  return Object.keys(map || {}).sort(function (a, b) { return (map[b] - map[a]) || (a < b ? -1 : 1); })
    .slice(0, n).map(function (k) { return k + ': ' + String(map[k]); });
}

/** PURE over one grid (testable): the capture's records + the legs behind them. */
function icHoldHangupsForGrid_(grid) {
  var recs = buildInboundCallRecords_(grid).filter(function (r) { return !r.isInternal; });
  var groups = icGroupLegsByRoot_(grid);
  var rootOf = {};
  Object.keys(groups).forEach(function (root) {
    groups[root].forEach(function (l) {
      var own = String(l[IC_COL.CALL_ID] == null ? '' : l[IC_COL.CALL_ID]).trim();
      if (own) rootOf[own] = root;
    });
  });
  var st = { captured: recs.length, flagged: 0, answeredFlagged: 0 };
  recs.forEach(function (r) {
    if (!r.abandonedOnHold) return;
    var shape = icHoldHangupShape_(groups[r.callId] || [],
      { linked: icHoldHangupLinkedLegs_(groups, rootOf, r.callId), callerNumber: r.callerNumber });
    if (!shape) return;
    icHoldHangupFold_(st, shape, r);
    if (r.disposition === 'answered') st.answeredFlagged++;
  });
  return st;
}

/** PURE. HOH-0's log line. */
function icHoldHangupLine_(st) {
  var c = st.byClass || {};
  return String(st.captured || 0) + ' captured outside calls; ' + String(st.flagged || 0) + ' flagged "hung up on hold" ('
    + String(st.answeredFlagged || 0) + ' of them answered) -- the flagged leg was the call\'s LAST '
    + String(c.final || 0) + ' (a real hang-up on hold), someone ANSWERED after it ' + String(c.answeredAfter || 0)
    + ' (a transfer side effect), the call went on unanswered ' + String(c.unansweredAfter || 0)
    + '; the flagged leg itself carried hold time on ' + String(st.flaggedLegHeld || 0)
    + ', named a Transfer To call on ' + String(st.flaggedLegTransferTo || 0)
    + ', ended with Cause = Transfer on ' + String(st.flaggedLegCauseTransfer || 0)
    + '; flagged calls with a Transfer To link ' + String(st.linkedCalls || 0)
    + ' (decided through the link: answered after ' + String((st.viaLink || {}).answeredAfter || 0)
    + ', unanswered after ' + String((st.viaLink || {}).unansweredAfter || 0) + ')';
}

/** PURE. One direction's stats as a log line (the diagnostic's per-date and TOTAL rows). */
function icIxtStatsLine_(st, captured) {
  var sc = st.sinceConnect || {};
  return String(captured || 0) + ' captured calls; ' + String(st.calls || 0) + ' gained an event -- linked transfers '
    + String(st.linked || 0) + ', timing-only attempts ' + String(st.timing || 0)
    + ' (calls with 1 / 2 / 3+: ' + [1, 2, '3+'].map(function (k) { return String((st.attemptsPerCall || {})[k] || 0); }).join(' / ')
    + '; placed after the call had been connected ' + IC_IXT_SINCE_BUCKETS_.map(function (b) {
      return b[0] + ' ' + String(sc[b[0]] || 0); }).join(', ')
    + '), ambiguous skipped ' + String(st.ambiguous || 0) + ' (agent on an inbound AND an outbound call at once '
    + String(st.twoCalls || 0) + '), internal dials left out (group reached an outside number) ' + String(st.outsideSkipped || 0);
}

/** PURE. Folds one date's IXT-1 / OXT-1 stats (one direction) into the running total (null starts one). */
function icIxtFoldStats_(total, st, captured) {
  var t = total || { days: 0, captured: 0, calls: 0, linked: 0, timing: 0, ambiguous: 0, twoCalls: 0, outsideSkipped: 0,
                     attemptsPerCall: { 1: 0, 2: 0, '3+': 0 }, sinceConnect: {}, samples: { linked: [], timing: [] } };
  IC_IXT_SINCE_BUCKETS_.forEach(function (b) { t.sinceConnect[b[0]] = t.sinceConnect[b[0]] || 0; });
  if (!st) return t;
  t.days++;
  t.captured += captured || 0;
  ['calls', 'linked', 'timing', 'ambiguous', 'twoCalls', 'outsideSkipped'].forEach(function (k) { t[k] += st[k] || 0; });
  [1, 2, '3+'].forEach(function (k) { t.attemptsPerCall[k] += (st.attemptsPerCall || {})[k] || 0; });
  IC_IXT_SINCE_BUCKETS_.forEach(function (b) { t.sinceConnect[b[0]] += (st.sinceConnect || {})[b[0]] || 0; });
  ['linked', 'timing'].forEach(function (k) {
    ((st.samples || {})[k] || []).forEach(function (s) { if (t.samples[k].length < 5) t.samples[k].push(s); });
  });
  return t;
}
