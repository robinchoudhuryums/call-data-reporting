'use strict';

// ST2 (broad-scan 2026-11-24, cycle 261 expansion E2) -- the READER-CONTRACT
// REGISTRY, first slice.
//
// Every report entry point DECLARES what it promises about five things, and
// one test checks the code reachable from it against the declaration:
//   cap        -- how its client window is bounded (SEC-1)
//   exceptions -- what it does with an exception day (#81): leaves it out,
//                 marks it, hands that to a callee, or (with a reason) neither
//   include    -- whether it honours an ADMIN's "include exception days" switch
//   journey    -- whether it reads the stored call path, and if so whether it
//                 states the retention horizon (INV-69, RH-1, G4)
//   cache      -- its tier: the 6 h report tier with a freshness anchor, the
//                 6 h tier plus the degraded 10-minute tier (GCA), its own, or none
//
// Why: the INV-69 pin, the #81 sweep and GCA-2 were each written for ONE
// reader and missed its siblings (F3, F9, F43). A declaration per entry point
// makes the sibling visible: a new report RPC that reads the per-call tables
// or caps a window fails the completeness test until it declares itself, and a
// declaration that stops matching the code fails until one of them is fixed.
//
// "Reachable" = the entry function plus every function IN THE SAME FILE it
// calls, transitively -- the file is the unit that owns a report. A promise
// kept in another file (computeSummary_ for the agent app, the picker's
// exception step in Util.gs) is declared `delegated:<where>`, never guessed.
//
// NOT covered by this slice (a later slice may add them): the read SOURCES and
// the queue-split verdict span (VS-1 pins those in manager-numbers.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');

function stripComments_(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
}
const FILES = {};
fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); }).forEach(function (f) {
  const src = stripComments_(fs.readFileSync(path.join(DASH, f), 'utf8'));
  const re = /^function\s+([\w$]+)\s*\(/gm;
  const starts = [];
  let m;
  while ((m = re.exec(src))) starts.push({ at: m.index, name: m[1] });
  const fns = {};
  starts.forEach(function (s, k) { fns[s.name] = src.slice(s.at, k + 1 < starts.length ? starts[k + 1].at : src.length); });
  FILES[f] = fns;
});
function reach(file, entry) {
  const fns = FILES[file] || {};
  const seen = {};
  seen[entry] = true;
  const queue = [entry];
  while (queue.length) {
    const body = fns[queue.shift()] || '';
    const call = /([\w$]+)\s*\(/g;
    let m;
    while ((m = call.exec(body))) {
      if (fns[m[1]] && !seen[m[1]]) { seen[m[1]] = true; queue.push(m[1]); }
    }
  }
  return Object.keys(seen).map(function (n) { return fns[n] || ''; }).join('\n');
}

const TOKENS = {
  cap:     /assertReportRangeCap_\(/,
  applied: /applyExceptionDays_\(|exceptionNotInSql_\(|readQcdGrid_\(|queueSplitNarrowedCopy_\(|exceptionDayFor_\(|metricsOffDayFn_\(|exceptionDaysInRange_\(|exceptionDaysNoteFor_\(/,
  marked:  /exceptionDayMark_\(|clExceptionMark_\(/,
  include: /setExceptionIncludeFromReq_\(/,
  jread:   /c\.journey|journey LIKE|journey::json|'c\.journey'|SELECT[^"\n]*\bjourney\b|\b(?:r|row|rec|call)\.journey\b/,
  jdisc:   /neonJourneyHeldFromIso_\(|journeyPrunedMeta_\(/,
  c6:      /REPORT_CACHE_TTL_SECONDS/,
  deg:     /DEGRADED_CACHE_TTL_SECONDS|inboundCacheTtlFor_\(/,
  anchor:  /reportFreshnessTag_\(|qcdAllFreshnessAnchor_\(/,
};
// The entry points a contract is REQUIRED for: a public function whose reach
// caps a report window, reads a per-call table, or reads the stored journey.
const NEEDS_CONTRACT = /assertReportRangeCap_\(|FROM (?:inbound_calls|outbound_calls|direct_calls|direct_call_history)\b|\bjourney\b/;
// Editor-run tools (probes, samples, parity runs, backfills, the prune): they
// exist to see what the data holds, and no manager reads them.
const EXEMPT = /^(probe|sample|score|run|diagnose|backfill)/;

// ── THE REGISTRY ──────────────────────────────────────────────────────────
// Read a line as the promise the surface makes. Change the code and the line
// together; a line that no longer matches the code fails below.
const CONTRACTS = {
  // My Department, IR, Insights, Missed -- the DQE reports.
  'Data.gs::getDepartmentSummary':           { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h' },
  'IndividualReport.gs::getIndividualReportInit': { cap: 'report', exceptions: 'delegated:Util.gs computeActiveAgentsInRange_ (PE-2)', include: 'honoured', journey: 'none', cache: 'delegated:individual_active (Util.gs)' },
  'IndividualReport.gs::getIndividualReport': { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h' },
  'IndividualReport.gs::sendIndividualReportEmail': { cap: 'report', exceptions: 'applied', include: 'not read', journey: 'none', cache: 'none' },
  'InsightsReport.gs::getInsightsReport':     { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h' },
  'InsightsReport.gs::sendInsightsReportEmail': { cap: 'report', exceptions: 'applied', include: 'not read', journey: 'none', cache: 'none' },
  'MissedCallsReport.gs::getMissedCallsReport': { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h' },
  'MissedCallsReport.gs::getMissedCallsSlice': { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h' },
  'DayQuickView.gs::getDayQuickView':         { cap: 'report', exceptions: 'delegated:each part re-reads its own day through its report (QV-2)', include: 'not read', journey: 'none', cache: 'none' },
  // The Overview and the queue reports.
  'CompanyOverview.gs::getCompanyOverview':   { cap: 'none:a fixed server-chosen window', exceptions: 'applied', include: 'not read', journey: 'none', cache: '6h+degraded' },
  'QCDReport.gs::getQcdAllDepartments':       { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'own:QCD_ALLDEPT_CACHE_TTL_SECONDS' },
  'QueueReportEmail.gs::sendQcdAllDeptEmail': { cap: 'report', exceptions: 'applied', include: 'not read', journey: 'none', cache: 'none' },
  // The agent app.
  'AgentHome.gs::getAgentHome':               { cap: 'report', exceptions: 'applied', include: 'not read', journey: 'omitted:a missed ring\'s wait / ring is left out where no journey is held, never guessed', cache: '6h' },
  'AgentDay.gs::getAgentDay':                 { cap: 'none:one day', exceptions: 'marked', include: 'not read', journey: 'omitted:its fidelity tiers + meta.degradedReason state each horizon (6d)', cache: 'none' },
  'AgentDay.gs::getAgentDayStrip':            { cap: 'report', exceptions: 'marked', include: 'not read', journey: 'none', cache: 'none' },
  // The per-call reports (each keeps its own window cap, SEC-1's note).
  'InboundReport.gs::getInboundReport':       { cap: 'own:INBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'disclosed', cache: '6h+degraded' },
  'InboundReport.gs::sendInboundReportEmail': { cap: 'own:INBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'disclosed', cache: 'none' },
  'InboundReport.gs::getInboundInsurerDaily': { cap: 'own:INBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h+degraded' },
  'InboundReport.gs::getInboundHeatmap':      { cap: 'own:INBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h+degraded' },
  'InboundReport.gs::getInboundHeatmapCell':  { cap: 'own:INBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'none' },
  'InboundReport.gs::getDeptDayAbandons':     { cap: 'none:one department-day', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'none' },
  'InboundReport.gs::getCallJourney':         { cap: 'none:one call', exceptions: 'marked', include: 'not read', journey: 'disclosed', cache: 'none' },
  'DirectCallReport.gs::getDirectCallReport': { cap: 'own:DIRECT_CALL_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h+degraded' },
  'DirectCallReport.gs::getDirectCallerDepts': { cap: 'own:DIRECT_CALL_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'none' },   // DWC-1, admin only
  'IndividualDirect.gs::getIndividualDirect': { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'none' },   // IRD-1
  'OutboundReport.gs::getOutboundReport':     { cap: 'own:OUTBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h+degraded' },
  'OutboundReport.gs::sendOutboundReportEmail': { cap: 'own:OUTBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'not read', journey: 'none', cache: 'none' },
  'OutboundReport.gs::getOutboundUncalled':   { cap: 'own:OUTBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'none' },
  'OutboundReport.gs::getOutboundCalledBack': { cap: 'own:OUTBOUND_MAX_RANGE_DAYS', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'none' },
  'OutboundReport.gs::getOutboundDirectCallbacks': { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h+degraded' },
  'OutboundReport.gs::getOutboundDirectRepeats': { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: 'none' },
  'OutboundReport.gs::getDeptOutboundSummary': { cap: 'report', exceptions: 'applied', include: 'honoured', journey: 'none', cache: '6h+degraded' },
  'CallerLookup.gs::getCallerLookup':         { cap: 'own:CALLER_LOOKUP_MAX_RANGE_DAYS', exceptions: 'marked', include: 'not read', journey: 'disclosed', cache: 'none' },
  // Admin pages over the per-call data.
  'TransferRetries.gs::getTransferRetries':   { cap: 'report', exceptions: 'marked', include: 'not read', journey: 'disclosed', cache: 'none' },
  'PartialDays.gs::getPartialDaySuggestions': { cap: 'none:a fixed look-back (PARTIAL_SUGGEST_DAYS_)', exceptions: 'applied', include: 'not read', journey: 'disclosed', cache: 'none' },
  'CallbackWorklist.gs::revealCallbackNumber': { cap: 'none:one caller', exceptions: 'none:it reveals one number on the live worklist', include: 'not read', journey: 'none', cache: 'none' },
};

function check(key, c) {
  const at = key.split('::');
  const body = reach(at[0], at[1]);
  const has = function (t) { return TOKENS[t].test(body); };
  const bad = [];
  // cap
  if (c.cap === 'report') { if (!has('cap')) bad.push('cap: declared "report" but no assertReportRangeCap_'); }
  else if (/^own:/.test(c.cap)) { if (body.indexOf(c.cap.slice(4)) === -1) bad.push('cap: declared ' + c.cap + ' but the constant is not used'); }
  else if (!/^none:.+/.test(c.cap)) bad.push('cap: must be report | own:<CONST> | none:<reason>');
  // exceptions
  if (c.exceptions === 'applied') { if (!has('applied')) bad.push('exceptions: declared "applied" but no exception-day step is reached'); }
  else if (c.exceptions === 'marked') {
    if (!has('marked')) bad.push('exceptions: declared "marked" but no exception mark is reached');
    if (has('applied')) bad.push('exceptions: declared "marked" but the step that LEAVES days out is reached -- declare "applied"');
  } else if (/^none:.+/.test(c.exceptions)) {
    if (has('applied') || has('marked')) bad.push('exceptions: declared none but the code applies or marks them -- update the contract');
  } else if (!/^delegated:.+/.test(c.exceptions)) bad.push('exceptions: must be applied | marked | delegated:<where> | none:<reason>');
  // include
  if (c.include === 'honoured') { if (!has('include')) bad.push('include: declared "honoured" but setExceptionIncludeFromReq_ is not reached'); }
  else if (c.include === 'not read') { if (has('include')) bad.push('include: declared "not read" but the switch is read -- declare "honoured"'); }
  else bad.push('include: must be honoured | not read');
  // journey
  if (c.journey === 'none') { if (has('jread')) bad.push('journey: declared "none" but the stored journey is read'); }
  else if (c.journey === 'disclosed') {
    if (!has('jread')) bad.push('journey: declared "disclosed" but no journey is read -- declare "none"');
    if (!has('jdisc')) bad.push('journey: reads the journey but states no horizon (neonJourneyHeldFromIso_ / journeyPrunedMeta_)');
  } else if (/^omitted:.+/.test(c.journey)) { if (!has('jread')) bad.push('journey: declared "omitted" but no journey is read -- declare "none"'); }
  else bad.push('journey: must be none | disclosed | omitted:<reason>');
  // cache
  if (c.cache === '6h' || c.cache === '6h+degraded') {
    if (!has('c6')) bad.push('cache: declared ' + c.cache + ' but REPORT_CACHE_TTL_SECONDS is not used');
    if (!has('anchor')) bad.push('cache: a 6 h key needs its freshness anchor (reportFreshnessTag_)');
    if (c.cache === '6h+degraded' && !has('deg')) bad.push('cache: declared the degraded tier but DEGRADED_CACHE_TTL_SECONDS / inboundCacheTtlFor_ is not used');
    if (c.cache === '6h' && has('deg')) bad.push('cache: the degraded tier is used -- declare "6h+degraded"');
  } else if (/^own:/.test(c.cache)) { if (body.indexOf(c.cache.slice(4)) === -1) bad.push('cache: declared ' + c.cache + ' but the constant is not used'); }
  else if (c.cache === 'none') { if (has('c6') || has('deg')) bad.push('cache: declared "none" but a report cache tier is used'); }
  else if (!/^delegated:.+/.test(c.cache)) bad.push('cache: must be 6h | 6h+degraded | own:<CONST> | delegated:<where> | none');
  return bad;
}

test('ST2: every report entry point that caps a window or reads per-call data declares a contract (or is an editor tool)', function () {
  const missing = [];
  Object.keys(FILES).forEach(function (f) {
    Object.keys(FILES[f]).forEach(function (n) {
      if (/_$/.test(n) || EXEMPT.test(n)) return;
      if (!NEEDS_CONTRACT.test(reach(f, n))) return;
      if (!CONTRACTS[f + '::' + n]) missing.push(f + '::' + n);
    });
  });
  assert.deepEqual(missing, [], 'these report entry points declare no contract: ' + missing.join(', ')
    + '. Add a line to CONTRACTS saying what each promises (cap / exceptions / include / journey / cache).');
});

test('ST2: no contract names an entry point that is gone', function () {
  const stale = Object.keys(CONTRACTS).filter(function (k) {
    const at = k.split('::');
    return !(FILES[at[0]] && FILES[at[0]][at[1]]);
  });
  assert.deepEqual(stale, [], 'contracts for functions that no longer exist: ' + stale.join(', '));
});

test('ST2: every contract matches the code it describes', function () {
  const broken = [];
  Object.keys(CONTRACTS).forEach(function (k) {
    check(k, CONTRACTS[k]).forEach(function (why) { broken.push(k + ' -- ' + why); });
  });
  assert.deepEqual(broken, [], '\n' + broken.join('\n'));
});

test('ST2: the checker bites -- a contract that overstates the code is caught', function () {
  // A self-test, so a regex typo cannot turn the registry into a rubber stamp.
  assert.ok(check('TransferRetries.gs::getTransferRetries', Object.assign({}, CONTRACTS['TransferRetries.gs::getTransferRetries'], { exceptions: 'applied' })).length);
  assert.ok(check('AgentDay.gs::getAgentDayStrip', Object.assign({}, CONTRACTS['AgentDay.gs::getAgentDayStrip'], { journey: 'disclosed' })).length);
  assert.ok(check('Data.gs::getDepartmentSummary', Object.assign({}, CONTRACTS['Data.gs::getDepartmentSummary'], { cache: 'none' })).length);
  assert.ok(check('QueueReportEmail.gs::sendQcdAllDeptEmail', Object.assign({}, CONTRACTS['QueueReportEmail.gs::sendQcdAllDeptEmail'], { include: 'honoured' })).length);
  assert.ok(check('InboundReport.gs::getInboundReport', Object.assign({}, CONTRACTS['InboundReport.gs::getInboundReport'], { cap: 'report' })).length);
});
