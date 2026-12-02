/**
 * F41-0 (owner 2026-12-02): READ-ONLY. How much would the per-queue split
 * (DQE col AI) change if talk followed the ANSWER?
 *
 * Today the split gives a parent call's talk (and its "has talk" count) to the
 * queue of the agent's EARLIEST leg on that call, while "answered" counts on
 * the queue whose leg connected. On an overflow call -- Spanish rang, nobody
 * answered, CSR answered -- Spanish gets the talk and CSR gets the answer
 * (scan F41). The alternative gives the talk to the queue of the agent's
 * earliest ANSWERED leg on the call (a call with no answered leg keeps
 * today's queue).
 *
 * The figures come from the build ITSELF: each held Call_Legs tab is run
 * through buildDQEHistoricalData in its read-only probe mode (opts.splitProbe
 * -- no sheet, Neon, Pipeline Health or ledger write), which hands back each
 * agent's in-window queue legs and own talk per call; today's rule is the
 * build's own dqeQueueSplitForAgent_. Nothing is restated by hand.
 *
 * Covers the Call_Legs tabs this workbook still holds (~14 days), newest
 * first, within the bulk time budget (Operator State #70). Logs, per queue,
 * talk minutes and average talk time under both rules, the calls that would
 * move, and sample call ids; returns the same as an object.
 */
var QSTALK_SAMPLE_IDS_ = 5;

/** PURE. One agent-day: today's split (the build's function) and the alternative. */
function qsTalkCompare_(legs, talk) {
  var tk = talk || {};
  var cur = JSON.parse(dqeQueueSplitForAgent_(legs || [], function (pid) { return tk[pid] || 0; },
    function (s) { return String(s); }));
  var ordered = (legs || []).slice().sort(function (a, b) {
    var av = (a.startPST === null || a.startPST === undefined) ? Infinity : a.startPST;
    var bv = (b.startPST === null || b.startPST === undefined) ? Infinity : b.startPST;
    return av - bv;
  });
  var earliest = {}, answeredQ = {};
  ordered.forEach(function (l) {
    var pid = l.parentCallId;
    if (!pid || pid === 'N/A') return;
    var q = l.queueName || '';
    if (!(pid in earliest)) earliest[pid] = q;
    if (l.answered && !(pid in answeredQ)) answeredQ[pid] = q;
  });
  var alt = {}, moved = [], talkParents = 0;
  Object.keys(earliest).forEach(function (pid) {
    var t = tk[pid] || 0;
    if (!(t > 0)) return;
    talkParents++;
    var to = (pid in answeredQ) ? answeredQ[pid] : earliest[pid];
    var e = alt[to] || (alt[to] = { t: 0, n: 0 });
    e.t += t; e.n++;
    if (to !== earliest[pid]) moved.push({ pid: pid, from: earliest[pid], to: to, sec: t });
  });
  return { cur: cur, alt: alt, moved: moved, talkParents: talkParents };
}

/** PURE. Sums agent-day comparisons into per-queue figures and totals. */
function qsTalkAggregate_(comparisons) {
  var byQ = {}, totals = { talkParents: 0, moved: 0, movedSec: 0, talkSec: 0 }, samples = [];
  var q = function (name) {
    return byQ[name] || (byQ[name] = { answered: 0, curSec: 0, curN: 0, altSec: 0, altN: 0, outCalls: 0, outSec: 0, inCalls: 0, inSec: 0 });
  };
  (comparisons || []).forEach(function (c) {
    Object.keys(c.cur || {}).forEach(function (name) {
      var e = q(name), s = c.cur[name];
      e.answered += s.a || 0; e.curSec += s.t || 0; e.curN += s.n || 0;
      totals.talkSec += s.t || 0;
    });
    Object.keys(c.alt || {}).forEach(function (name) { var e = q(name); e.altSec += c.alt[name].t; e.altN += c.alt[name].n; });
    totals.talkParents += c.talkParents || 0;
    (c.moved || []).forEach(function (m) {
      totals.moved++; totals.movedSec += m.sec;
      var f = q(m.from), t = q(m.to);
      f.outCalls++; f.outSec += m.sec; t.inCalls++; t.inSec += m.sec;
      if (samples.length < QSTALK_SAMPLE_IDS_) samples.push(m);
    });
  });
  return { byQueue: byQ, totals: totals, samples: samples };
}

function qsTalkHms_(sec) {
  var s = Math.round(sec || 0);
  return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
}

/** Editor / menu: run it. READ-ONLY. */
function diagnoseQueueSplitTalk() {
  var src = SpreadsheetApp.getActiveSpreadsheet();
  var targetSS = SpreadsheetApp.openById(getTargetSsId_());
  var dqe = targetSS.getSheetByName('DQE Historical Data');
  if (!dqe) throw new Error('DQE Historical Data not found in the target workbook.');
  var tabs = src.getSheets().map(function (s) { return s.getName(); })
    .filter(function (n) { return /^Call_Legs_\d{4}-\d{2}-\d{2}$/.test(n); }).sort().reverse();
  var t0 = Date.now(), budget = bulkTimeLimitMs_();
  var comparisons = [], days = [], skipped = [], stopped = false;
  for (var i = 0; i < tabs.length; i++) {
    if (Date.now() - t0 > budget * 0.8) { stopped = true; break; }
    var name = tabs[i];
    var grid = src.getSheetByName(name).getDataRange().getDisplayValues()
      .map(function (r) { return r.slice(0, MAX_COLS); });
    if (grid.length < 2) { skipped.push(name + ' (empty)'); continue; }
    var p = name.slice(10).split('-').map(Number);
    var shim = qsTalkRawShim_(grid, targetSS);
    var probe = {};
    try {
      buildDQEHistoricalData(shim, dqe, { expectedDate: new Date(p[0], p[1] - 1, p[2], 12, 0, 0), splitProbe: probe, skipNeon: true });
    } catch (e) { skipped.push(name + ' (' + (e && e.message ? e.message : e) + ')'); continue; }
    if (!probe.callDate) { skipped.push(name + ' (the build produced no rows)'); continue; }
    days.push(name.slice(10));
    (probe.agents || []).forEach(function (a) { comparisons.push(qsTalkCompare_(a.legs, a.talk)); });
  }
  var agg = qsTalkAggregate_(comparisons);
  var T = agg.totals;
  var pct = function (a, b) { return b ? (Math.round(1000 * a / b) / 10) + '%' : '0%'; };
  Logger.log('=== F41-0: per-queue talk if it followed the answer (READ-ONLY) ===');
  Logger.log('Days: %s%s', days.join(', ') || '(none)', stopped ? ' -- stopped at the time budget (the newest days are the sample)' : '');
  if (skipped.length) Logger.log('Skipped: %s', skipped.join('; '));
  Logger.log('VERDICT: %s of %s talk-bearing calls (%s) would move to another queue -- %s min of %s min of talk (%s).',
    String(T.moved), String(T.talkParents), pct(T.moved, T.talkParents),
    String(Math.round(T.movedSec / 60)), String(Math.round(T.talkSec / 60)), pct(T.movedSec, T.talkSec));
  Object.keys(agg.byQueue).sort().forEach(function (qn) {
    var e = agg.byQueue[qn];
    if (!e.curN && !e.altN && !e.answered) return;
    Logger.log('  %s: answered %s | talk now %s min over %s calls (avg %s) -> %s min over %s (avg %s) | moves out %s calls (%s min), in %s calls (%s min)',
      qn || '(no queue)', String(e.answered),
      String(Math.round(e.curSec / 60)), String(e.curN), e.curN ? qsTalkHms_(e.curSec / e.curN) : '-',
      String(Math.round(e.altSec / 60)), String(e.altN), e.altN ? qsTalkHms_(e.altSec / e.altN) : '-',
      String(e.outCalls), String(Math.round(e.outSec / 60)), String(e.inCalls), String(Math.round(e.inSec / 60)));
  });
  agg.samples.forEach(function (m) {
    Logger.log('  e.g. parent call %s: %s of talk, %s -> %s', m.pid, qsTalkHms_(m.sec), m.from || '(no queue)', m.to || '(no queue)');
  });
  return { days: days, skipped: skipped, stopped: stopped, totals: T, byQueue: agg.byQueue, samples: agg.samples };
}

/** The Raw Data stand-in the build reads in probe mode (rows as the import stages them). */
function qsTalkRawShim_(grid, parentSS) {
  return {
    getLastRow: function () { return grid.length; },
    getParent: function () { return parentSS; },
    getRange: function (row, col, nRows, nCols) {
      return {
        getDisplayValues: function () {
          return grid.slice(row - 1, row - 1 + nRows).map(function (r) {
            var out = [];
            for (var j = 0; j < nCols; j++) { var v = r[col - 1 + j]; out.push(v == null ? '' : String(v)); }
            return out;
          });
        },
      };
    },
  };
}
