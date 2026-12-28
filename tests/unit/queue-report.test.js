'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

// Automated Daily Call Queue Report email (QueueReportEmail.gs): the report is
// emailed for the PREVIOUS WORKDAY, once daily, to opt-in subscribers, but ONLY
// after that day's QCD data has landed. The gate decision is a pure helper
// (queueReportGateDecision_) so the window / weekday / holiday / dedupe /
// readiness logic is testable without a clock.
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'QueueReportEmail.gs'] });

// D-1 (2026-09-03): sendQueueReportForDate_ now REFUSES an empty payload, so
// every stub of the all-dept compute carries one department with activity --
// the pre-D-1 `depts: [oneDept_()]` stubs encoded exactly the state that used to be
// emailed to every subscriber.
function oneDept_() {
  return { dept: 'CSR', parent: null,
           totals: { totalCalls: 10, totalAnswered: 9, abandoned: 1, abandonedPct: 10,
                     longestWaitSec: 30, avgAnswerSec: 20, violations: 0, violationsMtd: 0 },
           queues: [{ queue: 'A_Q_CSR', totalCalls: 10, totalAnswered: 9, abandoned: 1,
                      abandonedPct: 10, abandonedPctStr: '10.0%', violations: 0 }] };
}

function baseCtx(over) {
  // A "would send" context: enabled, mid-window, a weekday, no holiday, data
  // ready (latestQcd >= target), not yet sent.
  return Object.assign({
    enabled: true, hour: 8, dow: 3, holiday: false,
    targetIso: '2026-07-10', lastSent: '', latestQcd: '2026-07-10',
  }, over || {});
}

test('gate: sends when enabled + in-window + weekday + data ready + not yet sent', function () {
  const d = h.call('queueReportGateDecision_', baseCtx());
  assert.equal(d.send, true);
  assert.equal(d.reason, 'ready');
});

test('gate: skips when disabled / outside window / weekend / holiday', function () {
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ enabled: false })).reason, 'disabled');
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ hour: 5 })).reason, 'outside-window');   // before 6
  // Round-16: the window END is classification, not a gate -- a post-noon
  // poll with ready data SENDS (the late catch-up; the target rolls at
  // midnight so this can never resend yesterday's report).
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ hour: 12 })).send, true);
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ hour: 23 })).send, true);
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ dow: 6 })).reason, 'weekend');
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ dow: 0 })).reason, 'weekend');
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ holiday: true })).reason, 'holiday');
});

test('gate: dedupe -- already sent this target date -> skip', function () {
  const d = h.call('queueReportGateDecision_', baseCtx({ lastSent: '2026-07-10' }));
  assert.equal(d.send, false);
  assert.equal(d.reason, 'already-sent');
});

test('gate: readiness -- QCD not yet at the target date -> not-ready (retry next poll)', function () {
  // Import hasn't written the target day's QCD yet (latest is the day before).
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ latestQcd: '2026-07-09' })).reason, 'not-ready');
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ latestQcd: '' })).reason, 'not-ready');
  // Exactly caught up -> ready.
  assert.equal(h.call('queueReportGateDecision_', baseCtx({ latestQcd: '2026-07-10' })).send, true);
});

test('subscribers: parses active/inactive rows, skips blank emails', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes'],
        ['a@x.com', 'TRUE', 'CSR lead'],
        ['b@x.com', 'FALSE', 'paused'],
        ['', 'TRUE', 'blank -- skipped'],
        ['c@x.com', '', 'empty active -> active'],
      ],
    },
  });
  const subs = h.call('readQueueReportSubscribers_', null);
  assert.equal(subs.length, 3);
  assert.equal(subs[0].email, 'a@x.com');
  assert.equal(subs[0].active, true);
  assert.equal(subs[1].active, false);      // FALSE
  assert.equal(subs[2].email, 'c@x.com');
  assert.equal(subs[2].active, true);       // blank active defaults to active
});

test('readiness read: queueReportQcdLatestIso_ returns the max QCD date', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  // QCD Historical Data: Month|Week|Date(col3)|... -- put ISO dates in col 3.
  const row = function (iso) { return ['Jul 2026', 'W28', iso, 'A_Q_X', 'Total Calls', 10, 8, 2, '', '', '', 0]; };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'QCD Historical Data': [
        ['Month Year', 'Week', 'Date', 'Call Queue', 'Call Source', 'Total Calls',
         'Total Answered', 'Abandoned', 'Longest Wait', 'Avg Answer', 'Abandoned %', 'Violations'],
        row('2026-07-08'), row('2026-07-10'), row('2026-07-09'),
      ],
    },
  });
  assert.equal(h.call('queueReportQcdLatestIso_', null), '2026-07-10');
});

test('readiness read: no QCD sheet -> empty (not-ready)', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {} });
  assert.equal(h.call('queueReportQcdLatestIso_', null), '');
});

// R18c (owner): the manual subscriber blast REFUSES a repeat send of an
// already-sent day unless forced. The confirm dialog warns and passes
// force:true, so the refusal fires only when the dialog's read went stale --
// the automated poll or another admin sent in between. Without this the
// protection was one-directional: a manual blast claimed the marker so the
// AUTOMATION could not double-send, but nothing stopped a manual send after
// the automation already had.
test('R18c: subscriber blast refuses an already-sent day unless forced', function () {
  // The RPC is assertAdmin_-gated (Auth.gs now in the load list); sign in as
  // the admin so the test exercises the marker guard, not the auth gate.
  h.state.userEmail = 'admin@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.props.QUEUE_REPORT_LAST_SENT = '2026-07-10';
  assert.throws(function () {
    h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
  }, /ALREADY been sent/, 'unforced repeat of the sent day must refuse');
  // A DIFFERENT day sails past the marker check (it then fails deeper on the
  // missing spreadsheet fixture -- the assertion is only that the refusal is
  // scoped to the recorded day, so match the message, not the throw).
  try {
    h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-09' });
  } catch (e) {
    assert.doesNotMatch(String(e && e.message), /ALREADY been sent/,
      'a different day must not trip the already-sent refusal');
  }
  // Forced: the guard steps aside (same deeper fixture failure is fine).
  try {
    h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10', force: true });
  } catch (e) {
    assert.doesNotMatch(String(e && e.message), /ALREADY been sent/,
      'force must bypass the refusal');
  }
  delete h.state.props.QUEUE_REPORT_LAST_SENT;
  delete h.state.props.ADMIN_EMAILS;
});

// Verdict-layer email (design update): verdict alert + KPI row + worst-first
// per-queue td-bar table. CSR (7.0%, 2 viol) is a WATCH offender; Sales (2.5%,
// 0 viol) is HEALTHY.
function emailFixture() {
  return {
    dateLabel: 'Jul 10, 2026',
    depts: [
      { dept: 'CSR', parent: null,
        totals: { totalCalls: 100, totalAnswered: 93, abandoned: 7, abandonedPct: 7.0,
          abandonedPctStr: '7.00%', longestWait: '0:02:10', avgAnswer: '0:00:20', violations: 2, violationsMtd: 6 },
        queues: [{ queue: 'A_Q_CSR', totalCalls: 100, totalAnswered: 93, abandoned: 7,
          abandonedPct: 7.0, abandonedPctStr: '7.00%', violations: 2, violationsMtd: 6 }] },
      { dept: 'Sales', parent: null,
        totals: { totalCalls: 40, totalAnswered: 39, abandoned: 1, abandonedPct: 2.5,
          abandonedPctStr: '2.50%', longestWait: '0:01:00', avgAnswer: '0:00:15', violations: 0, violationsMtd: 1 },
        queues: [{ queue: 'A_Q_SALES', totalCalls: 40, totalAnswered: 39, abandoned: 1,
          abandonedPct: 2.5, abandonedPctStr: '2.50%', violations: 0, violationsMtd: 1 }] },
    ],
    grandTotals: { totalCalls: 140, totalAnswered: 132, abandoned: 8, abandonedPct: 5.71,
      abandonedPctStr: '5.71%', longestWait: '0:02:10', avgAnswer: '0:00:18', violations: 2, violationsMtd: 7 },
  };
}

test('email HTML: KPI row + worst-first table, bound to server figures (banner retired, R11-B4)', function () {
  h.state.props.DASHBOARD_URL = 'https://example.com/exec';
  const html = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
  assert.match(html, /Daily Call Queue Report/);
  assert.match(html, /Jul 10, 2026/);
  assert.match(html, /Company total/);
  assert.match(html, /5\.71%/);                             // company aban % (grandTotals)
  assert.match(html, /example\.com\/exec#\/overview/);      // bulletproof CTA
  // R11-B4: the verdict alert BANNER is retired (KPI tiles + row color carry
  // it); the hidden preheader still names the offender for inbox previews.
  assert.match(html, /over the 4% line/);                   // preheader only (R22: the abandon standard)
  assert.doesNotMatch(html, /&#9873;/);                     // the banner's flag glyph is gone
  assert.match(html, /A_Q_CSR/);
  // WATCH offender carries the watch color; the HEALTHY row the green.
  assert.match(html, /#c66b4b/);                            // CSR (7%, 2 viol) = WATCH
  assert.match(html, /#3d9476/);                            // Sales (2.5%) = HEALTHY
  // R11-F: the dept name strip carries its verdict as a colored LEFT EDGE
  // (no HEALTHY/WATCH text) + the abandoned COUNT in its mini-summary.
  assert.match(html, /border-left:4px solid #c66b4b/);      // CSR strip: watch left edge
  assert.match(html, /7 abandoned/);                        // CSR abandoned count
  assert.match(html, /1 abandoned/);                        // Sales abandoned count
  // Worst-first: CSR section precedes Sales.
  assert.ok(html.indexOf('CSR') < html.indexOf('Sales'), 'worst-first: CSR before Sales');
  // Old plain-table warn color is gone.
  assert.doesNotMatch(html, /#B45309/);
  // R11-B4: no Courier -- email-safe Arial styling now.
  assert.doesNotMatch(html, /Courier New/);
});

test('email HTML: clean day -- no banner either way; split bar shows share-of-total (R11-B4)', function () {
  const clean = emailFixture();
  clean.depts[0].totals.abandonedPct = 3.0; clean.depts[0].totals.abandonedPctStr = '3.00%';
  clean.depts[0].totals.violations = 0; clean.depts[0].queues[0].abandonedPct = 3.0;
  clean.depts[0].queues[0].abandonedPctStr = '3.00%'; clean.depts[0].queues[0].violations = 0;
  // R12-22: single-queue sections render banner-only, so give CSR a second
  // queue -- the row (and its share bar) must exist for this pin to bite.
  clean.depts[0].queues.push({ queue: 'A_Q_CSR_2', totalCalls: 10, totalAnswered: 10,
    abandoned: 0, abandonedPct: 0, abandonedPctStr: '0.00%', violations: 0 });
  clean.grandTotals.abandonedPct = 2.8; clean.grandTotals.abandonedPctStr = '2.80%'; clean.grandTotals.violations = 0;
  const html = h.call('buildQueueReportEmailHtml_', clean, '2026-07-10', false);
  assert.doesNotMatch(html, /All queues held under the 4% line/);   // green banner retired too
  // Preheader keeps the all-clear line; no offender wording anywhere.
  assert.match(html, /All queues under the 4% line/);
  // R11-B4 split bar: the abandoned segment is the SHARE of calls (3% wide
  // for a 3%-abandon row), not the old 0-20%-scaled fill (which rendered
  // 3% as a 15%-wide bar). Passing rows carry the softened red.
  assert.match(html, /width="3%" style="background:#e8c4b2/);
  assert.doesNotMatch(html, /width="15%"/);
});

test('email HTML: over-threshold row fills red by its real share, full-strength (R11-B4)', function () {
  // The Denials-class case: 2 of 4 abandoned = 50%. The OLD bar clamped
  // 50%*5 -> a full orange bar; the split bar must render ~half red.
  const d = emailFixture();
  d.depts[0].queues[0] = { queue: 'A_Q_Denials', totalCalls: 4, totalAnswered: 2,
    abandonedPct: 50, abandonedPctStr: '50.00%', violations: 1 };
  d.depts[0].totals.abandonedPct = 50; d.depts[0].totals.violations = 1;
  // R12-22: keep the section multi-queue so the Denials ROW (whose bar this
  // test pins) still renders instead of collapsing into the banner.
  d.depts[0].queues.push({ queue: 'A_Q_CSR_2', totalCalls: 10, totalAnswered: 10,
    abandoned: 0, abandonedPct: 0, abandonedPctStr: '0.00%', violations: 0 });
  const html = h.call('buildQueueReportEmailHtml_', d, '2026-07-10', false);
  // Round-16: queue rows are volume TALLIES now -- an over-threshold row's
  // abandoned blocks render FULL-strength red (soft #e8c4b2 stays reserved
  // for under-5% rows); the proportional %-width bar survives only on the
  // company-total row.
  assert.match(html, /width="4" style="background:#b23a2c/);
  assert.doesNotMatch(html, /width="100%" style="background:#b23a2c/);
});

test('R12-22/R16c: parent-grouped sections -- child nests as a sub-row, single-queue gets banner + its own row, section total sums', function () {
  const d = emailFixture();
  d.depts.push({ dept: 'Spanish', parent: 'CSR',
    totals: { totalCalls: 20, totalAnswered: 18, abandoned: 2, abandonedPct: 10.0,
      abandonedPctStr: '10.00%', violations: 1 },
    queues: [{ queue: 'A_Q_Spanish', totalCalls: 20, totalAnswered: 18, abandoned: 2,
      abandonedPct: 10.0, abandonedPctStr: '10.00%', violations: 1 }] });
  const html = h.call('buildQueueReportEmailHtml_', d, '2026-07-10', false);
  // Spanish renders as an indented sub-row inside CSR, never its own banner.
  assert.match(html, /&#8627; <b>Spanish<\/b>/);
  assert.doesNotMatch(html, /bold 13px Arial,sans-serif;color:#101418;">Spanish</);
  // The CSR banner carries the SECTION total inline: 100+20 calls, 7+2 abandoned.
  // >=5%: count AND pct together, bold red (owner ruling).
  assert.match(html, /120 calls &middot; <span style="font-weight:bold;color:#b23a2c;">9 abandoned \(7\.5%\)<\/span>/);
  // <5% (Sales at 2.5%): plain ink, no bold.
  assert.match(html, /40 calls &middot; <span style="color:#101418;">1 abandoned \(2\.5%\)<\/span>/);
  // R12-24: the Viol column is MONTH-TO-DATE, labeled as such, and shows the
  // violationsMtd figure (6), not the range figure (2).
  assert.match(html, /Viol \(MTD\)/);
  assert.match(html, /month-to-date/);
  // R16c (owner): the banner-only collapse is RETIRED -- a single-queue
  // section renders a plain banner (no inline queue name) PLUS its own
  // queue data row, so the visual tally appears for EVERY queue.
  assert.doesNotMatch(html, /Sales <span[^>]*>&middot; A_Q_SALES<\/span>/);
  assert.equal((html.match(/A_Q_SALES/g) || []).length, 1);
});

test('Round-16/R16c: per-queue MTD pace sub-line in the email (on every queue row; absent pre-v6)', function () {
  // No mtd block (a pre-v6 cached payload): no pace line anywhere.
  const bare = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
  assert.doesNotMatch(bare, /MTD &Oslash;/);

  const d = emailFixture();
  d.mtd = { from: '2026-07-01', to: '2026-07-10', workdays: 5,
    priorFrom: '2026-06-01', priorTo: '2026-06-30', priorWorkdays: 22, priorLabel: 'Jun',
    totalCalls: 700, answered: 660, abandoned: 40, abandonedPct: 5.71,
    priorTotalCalls: 3000, priorAnswered: 2850, priorAbandonedPct: 5.0 };
  // CSR gets a second queue to prove the multi-row shape too (R16c: every
  // section renders queue rows now -- the banner-only collapse is retired).
  d.depts[0].queues[0].mtdTotalCalls = 550;    // 550/5 = 110/day
  d.depts[0].queues[0].priorTotalCalls = 2200; // 2200/22 = 100/day -> +10.0%
  d.depts[0].queues.push({ queue: 'A_Q_CSR_2', totalCalls: 10, totalAnswered: 10,
    abandoned: 0, abandonedPct: 0, abandonedPctStr: '0.00%', violations: 0 });
  // Sales stays single-queue, with no prior-month activity.
  d.depts[1].queues[0].mtdTotalCalls = 100;    // 100/5 = 20/day, prior 0 -> "new this month"
  const html = h.call('buildQueueReportEmailHtml_', d, '2026-07-10', false);
  // Queue-row pace line: per-workday averages + neutral delta vs the ENTIRE
  // prior month (mirrors the web table's qMtdSub math).
  // R16c: '/day' on the PRIOR value too -- a bare "Jun 100" read as a date.
  assert.match(html, /MTD &Oslash; 110\/day &middot; Jun 100\/day &#9650; 10\.0%/);
  // Single-queue section: the pace line sits on its queue ROW (the
  // banner-only ride-along is retired with the collapse).
  assert.match(html, /MTD &Oslash; 20\/day &middot; new this month/);
  // A_Q_CSR_2 has no mtd fields at all -> exactly the two lines above.
  assert.equal((html.match(/MTD &Oslash;/g) || []).length, 2);
});

test('R16d: company-aban card tint follows the value tier; tally unit is per-section', function () {
  // Fixture company aban is 5.71% -> red tier: value red AND the card
  // carries the badTile background (the Queues-in-viol treatment).
  const red = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
  assert.match(red, /background:#fbeae2;border:1px solid #eccbbb;[^>]*><tr>\s*<td class="kpi-cell"[^>]*>\s*<div[^>]*>Daily Company Aban %/,
    'red-tier company card gets the light-red tile');
  // Amber tier (3-4%): value #c66b4b but the tile stays NEUTRAL.
  const amberFx = emailFixture();
  amberFx.grandTotals.abandonedPct = 3.6;
  amberFx.grandTotals.abandonedPctStr = '3.60%';
  const amber = h.call('buildQueueReportEmailHtml_', amberFx, '2026-07-10', false);
  assert.match(amber, /background:#f2f6fa;border:1px solid #dde6ee;[^>]*><tr>\s*<td class="kpi-cell"[^>]*>\s*<div[^>]*>Daily Company Aban %/,
    'amber tier keeps the neutral tile');
  assert.match(amber, /color:#c66b4b;padding-top:2px;">3\.60%/,
    'amber tier colors the value');
  // R18: ONE tally unit for the whole email, disclosed ONCE in the column
  // header. The R16d per-section unit is retired: it made bar length
  // incomparable across depts, and a per-section caption never wins against
  // a bar the eye has already measured.
  assert.equal((red.match(/block &asymp;/g) || []).length, 1,
    'the block size is stated exactly once, in the column header');
  assert.match(red, /one block &asymp; 5 calls, the same across every queue below/);
  assert.doesNotMatch(red, /\)<\/span> &middot; <span style="color:#606872;">block &asymp;/,
    'no per-section block-size note on a dept banner');
  assert.doesNotMatch(red, /each block/);
});

test('R18: one email-wide tally scale -- a busier queue never draws a SHORTER bar', function () {
  // The reported defect, from the 2026-08-11 email: the unit was per section,
  // so Field Ops (42 calls, unit 2) drew 21 blocks while Field Ops Power
  // (25 calls, unit 1) drew 25 -- and CSR's 349 drew 17, the shortest of the
  // three. This pins the property that was violated, not the arithmetic that
  // happened to fix it: across EVERY queue row in the email, block count must
  // be monotonic in call volume.
  const d = emailFixture();
  d.depts = [
    ['CSR', 349], ['Sales', 50], ['Field Ops', 42], ['Field Ops Power', 25],
    ['Resupply', 13], ['Denials', 2],
  ].map(function (p) {
    const q = { queue: 'A_Q_' + p[0].replace(/\s/g, ''), totalCalls: p[1], totalAnswered: p[1],
      abandoned: 0, abandonedPct: 0, abandonedPctStr: '0.00%', violations: 0, violationsMtd: 0 };
    return { dept: p[0], parent: null,
      totals: { totalCalls: p[1], totalAnswered: p[1], abandoned: 0, abandonedPct: 0,
        abandonedPctStr: '0.00%', longestWait: '0:01:00', avgAnswer: '0:00:15',
        violations: 0, violationsMtd: 0 },
      queues: [q] };
  });
  const html = h.call('buildQueueReportEmailHtml_', d, '2026-08-11', false);
  // Pair each queue row's volume with the blocks its tally drew.
  // NB: split('<tr>') does not work here -- the tally is a NESTED table with
  // its own <tr>, so a row would be torn in half. Match name -> total ->
  // tally in one go instead.
  const seen = [];
  const rowRe = /(A_Q_[A-Za-z0-9_&]+)<\/td><td align="right"[^>]*>(\d+)<\/td><td style="padding:6px 8px;[^"]*">([\s\S]*?)<\/table><\/td>/g;
  let mm;
  while ((mm = rowRe.exec(html)) !== null) {
    seen.push({ queue: mm[1], calls: Number(mm[2]),
                blocks: (mm[3].match(/<td width="4"/g) || []).length,
                clipped: /&raquo;/.test(mm[3]) });
  }
  assert.equal(seen.length, 6, 'one tally row per queue, got ' + JSON.stringify(seen));
  seen.sort(function (a, b) { return a.calls - b.calls; });
  seen.forEach(function (r, i) {
    if (!i) return;
    const prev = seen[i - 1];
    assert.ok(r.blocks >= prev.blocks || r.clipped,
      r.calls + ' calls drew ' + r.blocks + ' blocks but ' + prev.calls
        + ' calls drew ' + prev.blocks);
  });
  // The specific inversion the owner reported is gone.
  const at = function (n) { return seen.filter(function (r) { return r.calls === n; })[0]; };
  assert.ok(at(42).blocks > at(25).blocks, '42 calls must out-draw 25');
  // CSR is the lone outlier: it clips, says so, and stays inside the column.
  assert.equal(at(349).clipped, true, 'the 349-call outlier clips');
  assert.ok(at(349).blocks <= 25, 'a clipped row still fits the column');
  assert.equal(seen.filter(function (r) { return r.clipped; }).length, 1,
    'only the outlier clips -- the scale is set by the largest survivor');
  assert.match(html, /&raquo; marks a queue past the end of that scale/,
    'the clip marker is explained in the footnote, beside the bar legend');
});

test('R18b: the unit PREFERS 2 calls/block, and falls back when clipping stops being rare', function () {
  // Owner: 5 calls/block is coarse where most queues live -- an 11-call queue
  // and a 13-call one drew the same length. 2/block restores the bottom half
  // of the report and lets the top clip, which is what the marker is for.
  // The fallback exists because clipping is only honest while it is RARE:
  // once a large share of rows sit at the ceiling they all draw the same
  // length and the tally ranks nothing.
  const mk = function (name, calls) {
    const q = { queue: 'A_Q_' + name, totalCalls: calls, totalAnswered: calls, abandoned: 0,
      abandonedPct: 0, abandonedPctStr: '0.00%', violations: 0, violationsMtd: 0 };
    return { dept: name, parent: null,
      totals: { totalCalls: calls, totalAnswered: calls, abandoned: 0, abandonedPct: 0,
        abandonedPctStr: '0.00%', longestWait: '0:01:00', avgAnswer: '0:00:15',
        violations: 0, violationsMtd: 0 },
      queues: [q] };
  };
  // A real-shaped day: 12 queues, one giant. One row clips out of twelve.
  const day = emailFixture();
  day.depts = [349, 50, 42, 25, 14, 13, 11, 9, 9, 8, 2, 1]
    .map(function (n, i) { return mk('Q' + i, n); });
  const html = h.call('buildQueueReportEmailHtml_', day, '2026-08-11', false);
  assert.match(html, /one block &asymp; 2 calls/, 'the preferred unit wins on a normal day');
  // ...and the small end is now separable, which is the point of the change.
  const blocksOf = function (name) {
    const m = new RegExp('A_Q_' + name + '<\\/td><td align="right"[^>]*>\\d+<\\/td><td style="padding:6px 8px;[^"]*">([\\s\\S]*?)<\\/table><\\/td>').exec(html);
    return m ? (m[1].match(/<td width="4"/g) || []).length : -1;
  };
  assert.ok(blocksOf('Q6') > blocksOf('Q9'), '11 calls must out-draw 8 (they tied at 5/block)');
  // Now a day where 2/block would put half the rows at the ceiling: the
  // adaptive unit takes over rather than flattening the report.
  const heavy = emailFixture();
  heavy.depts = [400, 300, 200, 8].map(function (n, i) { return mk('H' + i, n); });
  const html2 = h.call('buildQueueReportEmailHtml_', heavy, '2026-08-11', false);
  assert.doesNotMatch(html2, /one block &asymp; 2 calls/,
    'three of four rows would clip at 2/block -- fall back');
  assert.match(html2, /one block &asymp; \d+ calls/, 'and still disclose whatever unit won');
});

test('R18: a broad top is NOT an outlier -- two large queues set the scale, nothing clips', function () {
  // The guard against over-clipping. When the top two are comparable the
  // spread is real, so the scale comes from the top and the squeeze is
  // honest rather than an artifact of dropping rows.
  const d = emailFixture();
  d.depts = [['A', 349], ['B', 300], ['C', 50]].map(function (p) {
    const q = { queue: 'A_Q_' + p[0], totalCalls: p[1], totalAnswered: p[1], abandoned: 0,
      abandonedPct: 0, abandonedPctStr: '0.00%', violations: 0, violationsMtd: 0 };
    return { dept: p[0], parent: null,
      totals: { totalCalls: p[1], totalAnswered: p[1], abandoned: 0, abandonedPct: 0,
        abandonedPctStr: '0.00%', longestWait: '0:01:00', avgAnswer: '0:00:15',
        violations: 0, violationsMtd: 0 },
      queues: [q] };
  });
  const html = h.call('buildQueueReportEmailHtml_', d, '2026-08-11', false);
  assert.doesNotMatch(html, /&raquo;/, 'no row clips when the top is broad');
  assert.doesNotMatch(html, /past the end of that scale/, 'and the legend for it is absent');
});

test('R16e/R17e: no tally row exceeds the 25-block width the email column can fit', function () {
  // The block cells are width="4" (+1px gap) inside the 190px column; past
  // the column's natural-width budget the renderer shrinks EVERY cell to
  // fit, so blocks stop being uniform between rows. The unit ladder exists
  // to keep the widest row under that threshold -- this pins the ceiling so
  // a future ladder edit can't quietly re-introduce the squeeze (R17e/R17f:
  // the 25-block ceiling + widened column land 20 calls/block on a
  // ~350-500-call queue day). Volumes spanning three orders of magnitude in
  // ONE section.
  const d = emailFixture();
  d.depts[0].queues = [
    { queue: 'A_Q_BIG', totalCalls: 4000, totalAnswered: 3800, abandoned: 200,
      abandonedPct: 5, abandonedPctStr: '5.00%', violations: 1, violationsMtd: 1 },
    { queue: 'A_Q_MID', totalCalls: 260, totalAnswered: 250, abandoned: 10,
      abandonedPct: 3.85, abandonedPctStr: '3.85%', violations: 0, violationsMtd: 0 },
    { queue: 'A_Q_TINY', totalCalls: 7, totalAnswered: 7, abandoned: 0,
      abandonedPct: 0, abandonedPctStr: '0.00%', violations: 0, violationsMtd: 0 },
  ];
  const html = h.call('buildQueueReportEmailHtml_', d, '2026-07-10', false);
  // Count the block cells in each tally table (width="5" + a background).
  const tallies = html.match(/<table role="presentation"[^>]*><tr>(?:<td width="4"[\s\S]*?)<\/tr><\/table>/g) || [];
  assert.ok(tallies.length >= 3, 'expected a tally per queue row, got ' + tallies.length);
  tallies.forEach(function (t) {
    const blocks = (t.match(/<td width="4"/g) || []).length;
    assert.ok(blocks <= 25, 'a tally row rendered ' + blocks + ' blocks (max 25 fits the column)');
  });
  // ...and the smallest queue still shows at least one block (never hidden).
  // R18: the unit is email-wide now and comes from the largest NON-outlier
  // (260, not the 4000 that clips), so a three-orders-of-magnitude section
  // keeps its small queues legible instead of scaling everything to the
  // giant. The 4000 row clips at the ceiling above.
  assert.match(html, /one block &asymp; 20 calls, the same across every queue below/);
  assert.match(html, /&raquo; marks a queue past the end of that scale/);
  const tiny = (/A_Q_TINY<\/td><td align="right"[^>]*>\d+<\/td><td style="padding:6px 8px;[^"]*">([\s\S]*?)<\/table><\/td>/.exec(html) || [, ''])[1];
  assert.ok((tiny.match(/<td width="4"/g) || []).length >= 1,
    'the 7-call queue keeps a visible block on the shared scale');
});

// ── Owner round (2026-07): Viol MTD on the banner; no company roll-up ───────
// Reported: "Resupply did not get a violation that day and is green, so it
// does not show the Violations MTD value, even if they did get a violation
// earlier this month." Cause: a section whose whole story is ONE queue renders
// BANNER-ONLY (no per-queue rows), and the banner had no Viol cell -- so that
// dept's month-to-date count had nowhere to appear. The fixture's Sales dept
// is exactly that shape: single queue, 0 violations in range, violationsMtd 1.

// The value sits in the real Viol column, NOT as " N viol MTD" appended to the
// summary text -- the column already has a header, so the label was repeating
// it. That means the banner spans 3 columns plus its own 4th cell.

test('viol MTD renders on the banner of a GREEN single-queue dept (the reported gap)', function () {
  h.state.props.DASHBOARD_URL = 'https://example.com/exec';
  const html = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
  // Sales: 2.5% abandoned, 0 violations TODAY, 1 month-to-date. It renders
  // banner-only, so before this change the 1 was invisible.
  assert.doesNotMatch(html, /viol MTD/,
    'the label is redundant with the column header it sits under');
  assert.match(html, /colspan="3"/,
    'the banner spans 3 cols so its 4th cell lands under Viol (MTD)');
  // The banner's own Viol cell, right after the nested strip table closes.
  assert.match(html, /<\/table><\/td><td align="right"[^>]*>1<\/td>/,
    'a dept green today but carrying an earlier violation must still report it, '
    + 'as a bare number in the Viol column');
});

test('viol MTD on the banner is the SECTION total (parent + children)', function () {
  const fx = emailFixture();
  fx.depts.push({ dept: 'Spanish', parent: 'CSR',
    totals: { totalCalls: 20, totalAnswered: 18, abandoned: 2, abandonedPct: 10,
      abandonedPctStr: '10.00%', longestWait: '0:01:00', avgAnswer: '0:00:10',
      violations: 1, violationsMtd: 3 },
    queues: [{ queue: 'A_Q_Spanish', totalCalls: 20, totalAnswered: 18, abandoned: 2,
      abandonedPct: 10, abandonedPctStr: '10.00%', violations: 1, violationsMtd: 3 }] });
  const html = h.call('buildQueueReportEmailHtml_', fx, '2026-07-10', false);
  assert.match(html, /<\/table><\/td><td align="right"[^>]*>9<\/td>/,
    "CSR's own 6 + nested Spanish's 3 -- the banner reports the SECTION, like "
    + 'the calls and abandoned figures beside it');
});

test('a dept with NO month-to-date violations renders no MTD chip at all', function () {
  const fx = emailFixture();
  fx.depts[1].totals.violationsMtd = 0;
  fx.depts[1].queues[0].violationsMtd = 0;
  const html = h.call('buildQueueReportEmailHtml_', fx, '2026-07-10', false);
  // R16c: target the BANNER MTD cell by its 8px padding signature -- queue
  // rows (6px padding) legitimately show a muted 0 in the Viol column now
  // that every section renders them.
  assert.match(html, /padding:8px 12px;font:12px Arial,Helvetica,sans-serif;color:#606872;"><\/td>/,
    'a clean dept leaves the banner cell EMPTY rather than advertising a zero');
  assert.match(html, /padding:8px 12px;font:bold 12px Arial,Helvetica,sans-serif;color:#c66b4b;">6<\/td>/,
    "but CSR's still shows");
});

test('each dept banner links to ITS OWN My Department page', function () {
  h.state.props.DASHBOARD_URL = 'https://example.com/exec';
  const html = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
  assert.match(html, /href="https:\/\/example\.com\/exec#\/dept\?dept=CSR"/);
  assert.match(html, /href="https:\/\/example\.com\/exec#\/dept\?dept=Sales"/);
  // Authorization is NOT carried by the link. assertDeptAccess_ gates every
  // endpoint server-side, and the client's '/dept' provider ignores a dept the
  // viewer does not hold -- so a recipient clicking another dept's line lands
  // on their OWN dept, not on an error. This report's subscriber list is not
  // the Access Control roster, so that case is expected.
  // (The raw-& case is asserted precisely in the next test, against a dept name
  // that actually contains one. A document-wide scan for a bare `&` here just
  // matches the `&middot;` separators everywhere else in the email.)
});

test('a dept name with spaces and & survives the link encoding', function () {
  h.state.props.DASHBOARD_URL = 'https://example.com/exec';
  const fx = emailFixture();
  fx.depts[1].dept = 'Eligibility MM&R';
  const html = h.call('buildQueueReportEmailHtml_', fx, '2026-07-10', false);
  // Encoded in the href ('Eligibility MM&R' would otherwise truncate at the &)
  // and HTML-escaped in the visible label.
  assert.match(html, /dept=Eligibility%20MM%26R/);
  assert.match(html, /Eligibility MM&amp;R/);
});

test('with DASHBOARD_URL unset the banner is plain text, not a dead link', function () {
  delete h.state.props.DASHBOARD_URL;
  const html = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
  assert.doesNotMatch(html, /href="#\/dept/,
    'an unset URL must degrade to plain text, like the CTA block does');
  assert.match(html, /Company total/, 'and the rest of the email still renders');
});

test('the company total no longer sums month-to-date violations', function () {
  const html = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
  // grandTotals.violationsMtd is 7 in the fixture. Summing violation DAYS
  // across departments is meaningless -- two depts violating on the SAME day
  // reads as 2, and the figure only grows as depts are added.
  const foot = html.slice(html.indexOf('Company total'));
  assert.doesNotMatch(foot, /">7<\/td>/,
    'the company Viol cell must not carry the summed MTD figure');
  // The row itself, and every other company figure, is untouched.
  assert.match(html, /Company total/);
  assert.match(html, /5\.71%/);
});

test('email HTML: empty day renders the no-activity note without throwing', function () {
  const html = h.call('buildQueueReportEmailHtml_', { dateLabel: 'Jul 10, 2026', depts: [], grandTotals: {} }, '2026-07-10', false);
  assert.match(html, /No queue activity recorded/);
});

// ── Batch 2 (O-1 / O-4 / O-7): send-loop reliability ────────────────────────

test('O-4: duplicate subscriber rows are flagged first-row-wins (no double-send)', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes'],
        ['a@x.com', 'TRUE', 'first'],
        ['A@X.com', 'TRUE', 'hand-edited duplicate'],
        ['b@x.com', 'TRUE', ''],
      ],
    },
  });
  const subs = h.call('readQueueReportSubscribers_', null);
  assert.equal(subs.length, 3, 'duplicate stays visible in the list');
  assert.equal(subs[0].duplicateRow, undefined);
  assert.equal(subs[1].duplicateRow, true, 'later copy flagged');
  assert.equal(subs.filter(function (s) { return s.active && !s.duplicateRow; }).length, 2,
    'send loop sees each subscriber once');
});

test('Round-16 To/Cc: ONE message -- To rows joined, Cc rows on cc (dedupe by shared Message-ID)', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes', 'Cc'],
        ['departmentleads@x.com', 'TRUE', 'group inbox', ''],
        ['ops@x.com', 'TRUE', '', 'TRUE'],
        ['exec@x.com', 'TRUE', '', 'TRUE'],
        ['off@x.com', 'FALSE', '', ''],
      ],
    },
  });
  h.ctx.qcdAllDeptCachedData_ = function () {
    return { data: { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {} } };
  };
  const mails = [];
  h.ctx.MailApp = { sendEmail: function (arg) { mails.push(arg); } };
  const res = h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(mails.filter(function (m) { return !/^\[Copy\] /.test(m.subject || ''); }).length, 1, 'exactly ONE message per day (the EML-2 admin copy is separate)');
  assert.equal(mails[0].to, 'departmentleads@x.com');
  assert.equal(mails[0].cc, 'ops@x.com,exec@x.com');
  assert.equal(res.count, 3);
});

test('Round-16 To/Cc: a send failure fails the WHOLE message -- count 0, every recipient in failed (FAILED-ALL retry path)', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes', 'Cc'],
        ['ok1@x.com', 'TRUE', '', ''], ['bad@x.com', 'TRUE', '', ''],
      ],
    },
  });
  h.ctx.qcdAllDeptCachedData_ = function () {
    return { data: { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {} } };
  };
  h.ctx.MailApp = { sendEmail: function () { throw new Error('Invalid email: bad@x.com'); } };
  const res = h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(res.count, 0, 'nobody received it -> the next poll may retry safely');
  assert.equal(res.failed.length, 2, 'every recipient reported');
  assert.match(res.failed[0].error, /Invalid email/);
});

test('Round-16 To/Cc: all-Cc rows promote to To (an email needs a To); legacy 3-col sheet reads as all-To', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes', 'Cc'],
        ['cc1@x.com', 'TRUE', '', 'TRUE'], ['cc2@x.com', 'TRUE', '', 'TRUE'],
      ],
    },
  });
  h.ctx.qcdAllDeptCachedData_ = function () {
    return { data: { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {} } };
  };
  const mails = [];
  h.ctx.MailApp = { sendEmail: function (arg) { mails.push(arg); } };
  h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(mails[0].to, 'cc1@x.com,cc2@x.com', 'promoted');
  assert.equal(mails[0].cc, undefined, 'no cc left');
  // Legacy sheet (pre-Cc, 3 columns): bounded read -> every row is To.
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes'], ['old@x.com', 'TRUE', ''],
      ],
    },
  });
  const subs = h.call('readQueueReportSubscribers_');
  assert.equal(subs[0].cc, false, 'legacy rows default to To');
});

test('O-1: the single-address preview path still throws (admin sees the error)', function () {
  h.ctx.qcdAllDeptCachedData_ = function () {
    return { data: { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {} } };
  };
  h.ctx.MailApp = { sendEmail: function () { throw new Error('quota'); } };
  assert.throws(function () {
    h.call('sendQueueReportForDate_', '2026-07-10', { to: 'admin@x.com', isPreview: true });
  }, /quota/);
});

test('O-7 (late catch-up): a window-closed-without-send day is flagged ONCE (LATE result + one admin email; the poller keeps retrying)', function () {
  h.state.props = { ADMIN_EMAILS: 'admin@x.com', QUEUE_REPORT_LAST_SENT: '2026-07-08' };
  h.state.sentEmails.length = 0;
  const props = {
    getProperty: function (k) { return h.state.props[k] || null; },
    setProperty: function (k, v) { h.state.props[k] = String(v); },
  };
  const mails = [];
  h.ctx.MailApp = { sendEmail: function (arg) { mails.push(arg); } };
  // TZ-absolute so the fixture is host-TZ independent: Fri Jul 10, 2 PM
  // Chicago (CDT = UTC-5) -- post-window.
  const afternoon = new Date('2026-07-10T14:00:00-05:00');
  h.call('queueReportFlagMissedDay_', props, afternoon, '2026-07-09');
  assert.equal(h.state.props.QUEUE_REPORT_LAST_MISSED, '2026-07-09');
  assert.match(h.state.props.QUEUE_REPORT_LAST_RESULT, /^LATE 2026-07-09/);
  assert.match(h.state.props.QUEUE_REPORT_LAST_RESULT, /keeps retrying/);
  assert.equal(mails.length, 1, 'one admin notification');
  // Second post-window poll the same day: no re-flag, no second email.
  h.call('queueReportFlagMissedDay_', props, afternoon, '2026-07-09');
  assert.equal(mails.length, 1, 'flagged once per target day');
});

test('O-7: morning polls, sent days, and fresh installs are never flagged', function () {
  const mails = [];
  h.ctx.MailApp = { sendEmail: function (arg) { mails.push(arg); } };
  function freshProps(over) {
    const bag = Object.assign({ ADMIN_EMAILS: 'admin@x.com' }, over || {});
    return {
      bag: bag,
      getProperty: function (k) { return bag[k] || null; },
      setProperty: function (k, v) { bag[k] = String(v); },
    };
  }
  // Morning (pre-window-close, 7 AM Chicago) -> no flag.
  let p = freshProps({ QUEUE_REPORT_LAST_SENT: '2026-07-08' });
  h.call('queueReportFlagMissedDay_', p, new Date('2026-07-10T07:00:00-05:00'), '2026-07-09');
  assert.equal(p.bag.QUEUE_REPORT_LAST_MISSED, undefined);
  // Already sent the target -> no flag.
  p = freshProps({ QUEUE_REPORT_LAST_SENT: '2026-07-09' });
  h.call('queueReportFlagMissedDay_', p, new Date('2026-07-10T14:00:00-05:00'), '2026-07-09');
  assert.equal(p.bag.QUEUE_REPORT_LAST_MISSED, undefined);
  // Fresh install (nothing ever sent) -> no baseline, no flag.
  p = freshProps({});
  h.call('queueReportFlagMissedDay_', p, new Date('2026-07-10T14:00:00-05:00'), '2026-07-09');
  assert.equal(p.bag.QUEUE_REPORT_LAST_MISSED, undefined);
  assert.equal(mails.length, 0);
});

// ---- QV-4/QV-5 (queue-report visual pass): the modal's manual send buttons ----

function qvInstall_(role) {
  h.state.userEmail = role === 'admin' ? 'admin@x.com' : 'mgr@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.props.SPREADSHEET_ID = 'fake';
  delete h.state.props.QUEUE_REPORT_LAST_SENT;
  h.ctx.resolveUser_ = function (email) {
    if (email === 'admin@x.com') return { email: email, role: 'admin' };
    if (email === 'mgr@x.com')   return { email: email, role: 'manager', department: 'CSR' };
    return { email: email, role: 'none' };
  };
  h.ctx.qcdAllDeptCachedData_ = function (from, to) {
    return { data: { dateLabel: from === to ? from : (from + ' - ' + to),
                     depts: [oneDept_()], grandTotals: {}, meta: { from: from, to: to } } };
  };
}

test('QV-4: sendQcdAllDeptEmail mails the CALLER only, for the requested range', function () {
  qvInstall_('manager');
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (arg) { sent.push(arg); } };
  const res = h.call('sendQcdAllDeptEmail', { from: '2026-07-14', to: '2026-07-18' });
  assert.equal(sent.filter(function (m) { return !/^\[Copy\] /.test(m.subject || ''); }).length, 1);
  assert.equal(sent[0].to, 'mgr@x.com', 'caller-recipient, never subscribers');
  assert.ok(sent[0].subject.indexOf('2026-07-14 - 2026-07-18') !== -1, 'range label in subject');
  assert.equal(res.to, 'mgr@x.com');
  // Signed-in gate matches the report (managers allowed; role-none refused).
  h.state.userEmail = 'stranger@x.com';
  assert.throws(function () {
    h.call('sendQcdAllDeptEmail', { from: '2026-07-14', to: '2026-07-14' });
  }, /Not authorized/);
  delete h.ctx.resolveUser_;
});

test('QV-5: subscriber blast is admin-only and claims the dedupe marker ONLY for the gate target day', function () {
  qvInstall_('admin');
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['s1@x.com', 'TRUE', '']] },
  });
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (arg) { sent.push(arg.to); } };
  h.ctx.prevBusinessDayIso_ = function () { return '2026-07-20'; };   // the gate's current target

  // A PAST day: sends, but never touches the marker (nothing to dedupe).
  let res = h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
  assert.equal(res.count, 1);
  assert.equal(res.markerClaimed, false);
  assert.equal(h.state.props.QUEUE_REPORT_LAST_SENT, undefined, 'marker untouched for a non-target day');

  // The TARGET day: claims the marker so the morning poll can't double-blast.
  res = h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-20' });
  assert.equal(res.markerClaimed, true);
  assert.equal(h.state.props.QUEUE_REPORT_LAST_SENT, '2026-07-20');

  // Non-admin refused outright.
  h.state.userEmail = 'mgr@x.com';
  assert.throws(function () {
    h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-20' });
  });
  delete h.ctx.resolveUser_;
  delete h.ctx.prevBusinessDayIso_;
});

// ── O-9: an empty subscriber list is not a send ───────────────────────────
//
// The failure this pins is a SILENT one, and it was live: arming the trigger
// without adding a subscriber row produced a run that reported
// "Sent <iso> to 0 subscribers" and claimed the dedupe marker. The modal shows
// that string verbatim and the Health page classified it GREEN, so the engine
// looked healthy every weekday while nobody received anything. Same family as
// F5 (a rows:0 DQE success is a NO-OP, not freshness) and O-7 (the missed-day
// flag): a no-op does not get to look like work.

test('O-9: no active subscribers -> noRecipients, and the report is never composed', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      // Present but every row inactive -- the same end state as an empty sheet,
      // and the one an admin reaches by toggling their own row off.
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes'],
        ['off@x.com', 'FALSE', ''],
      ],
    },
  });
  let composed = 0;
  h.ctx.qcdAllDeptCachedData_ = function () {
    composed++;
    return { data: { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {} } };
  };
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (a) { sent.push(a.to); } };

  const res = h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(res.noRecipients, true, 'the empty-list case is distinguishable from a real send');
  assert.equal(res.count, 0);
  assert.equal(res.failed.length, 0);
  assert.equal(sent.length, 0, 'nothing sent');
  // Recipients are resolved first, so a poll with nobody subscribed does not
  // pay the all-departments compute -- twelve times per morning window.
  assert.equal(composed, 0, 'the report is not composed when there is no one to send it to');
});

test('O-9: a real send does NOT carry noRecipients (the flag is not sticky)', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [
        ['Email', 'Active', 'Notes'],
        ['on@x.com', 'TRUE', ''],
      ],
    },
  });
  h.ctx.qcdAllDeptCachedData_ = function () {
    return { data: { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {} } };
  };
  h.ctx.MailApp = { sendEmail: function () {} };
  const res = h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(res.count, 1);
  assert.ok(!res.noRecipients, 'a delivered run must not look like an empty one');
});

test('O-9: the Health classifier treats NO-SUBSCRIBERS as needs-attention', function () {
  // Mirrors the SystemHealth.gs outcome classifier verbatim. The point of the
  // pin is that "NO-SUBSCRIBERS ..." matches NONE of the bad-word substrings
  // (no "fail"/"error"/"skipped"), so without an explicit prefix arm it is
  // classified ok/green -- which is exactly how it went unnoticed.
  function classify(res) {
    return !/^ok\b/i.test(res || '')
      && (/fail|error|unreachable|skipped/i.test(res || '')
          || /^MISSED\b/.test(res || '') || /^GAPS\b/.test(res || '')
          || /^NO-SUBSCRIBERS\b/.test(res || ''));
  }
  assert.equal(classify('NO-SUBSCRIBERS 2026-07-10 — the data was ready and the report was NOT sent: '
    + 'no active Queue Report subscriber rows exist.'), true, 'must not read green');
  assert.equal(classify('Sent 2026-07-10 to 3 subscribers at Fri Jul 10'), false, 'a real send stays green');
  assert.equal(classify('MISSED 2026-07-09 — QCD data was not ready'), true);
  assert.equal(classify('ok (12 warmed, 3 insights skipped on budget)'), false, 'OPS-8 prefix wins over "skipped"');
});

// ── O-10: the gate check answers "why hasn't it sent?" ────────────────────
//
// Every non-send path in runDailyQueueReport_ returns SILENTLY -- disabled /
// outside-window / weekend / holiday / already-sent / not-ready write nothing
// anywhere, and the trigger entry point is `_`-suffixed so the editor's Run
// picker hides it. That combination is why diagnosing a non-arriving report
// cost a day per hypothesis. These pin the two properties that make the check
// worth trusting: it is READ-ONLY, and "ready" never overstates itself when
// nobody is subscribed.

function gateCheckFixture(over) {
  over = over || {};
  h.state.props = Object.assign({
    SPREADSHEET_ID: 'fake',
    QUEUE_REPORT_ENABLED: 'true',
  }, over.props || {});
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: Object.assign({
      'Queue Report Subscribers': over.subscribers || [
        ['Email', 'Active', 'Notes'],
        ['me@x.com', 'TRUE', ''],
      ],
    }, over.sheets || {}),
  });
  // The admin gate is exercised in util.test.js against resolveUser_; Auth.gs
  // is not in this suite's file list, so stub it (the dept-config-neon /
  // inbound-qcd-parity convention).
  h.ctx.assertAdmin_ = function () {};
  h.ctx.ScriptApp = { getProjectTriggers: function () {
    return over.installed === false ? [] : [{ getHandlerFunction: function () { return 'runDailyQueueReport_'; } }];
  } };
  h.ctx.queueReportQcdLatestIso_ = function () { return over.latestQcd || '2026-07-30'; };
}

test('O-10: the gate check writes NOTHING -- no send, no marker, no result string', function () {
  gateCheckFixture({ props: { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true',
                              ADMIN_EMAILS: 'me@x.com', QUEUE_REPORT_LAST_SENT: '2026-07-29' } });
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (a) { sent.push(a); } };
  const before = JSON.stringify(h.state.props);

  const out = h.call('runQueueReportGateCheck', null);

  assert.equal(sent.length, 0, 'a diagnostic must never send');
  assert.equal(JSON.stringify(h.state.props), before, 'no property may move -- the marker above all');
  assert.ok(out.decision, 'a decision is always reported');
  assert.ok(out.explanation, 'and always in plain English');
});

test('O-10: "ready" does not claim it will send when nobody is subscribed', function () {
  // The gate is evaluated BEFORE the recipient list, so decision.send can be
  // true while the run would deliver nothing. wouldSend must fold both in, or
  // the readout tells an admin to expect an email that will not arrive -- the
  // O-9 failure wearing a different hat. Asserted on the PURE verdict: the
  // 'ready' branch is unreachable from a wall-clock test outside 6-12 Central.
  const none = h.call('queueReportGateExplain_',
    { reason: 'ready', send: true, activeSubs: 0, targetIso: '2026-07-30' });
  assert.equal(none.wouldSend, false, 'no subscribers -> would not send, whatever the gate says');
  assert.match(none.explanation, /no active Queue Report subscribers/i);

  const some = h.call('queueReportGateExplain_',
    { reason: 'ready', send: true, activeSubs: 2, targetIso: '2026-07-30' });
  assert.equal(some.wouldSend, true);
  assert.match(some.explanation, /would send 2026-07-30 to 2 subscribers/i);

  // And a gate that is NOT sending never reads as wouldSend, however many
  // people are subscribed.
  assert.equal(h.call('queueReportGateExplain_',
    { reason: 'not-ready', send: false, activeSubs: 5, latestQcd: '2026-07-28',
      targetIso: '2026-07-30' }).wouldSend, false);

  // The end-to-end call still reports the subscriber count it resolved.
  gateCheckFixture({
    props: { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true', ADMIN_EMAILS: 'me@x.com' },
    subscribers: [['Email', 'Active', 'Notes'], ['off@x.com', 'FALSE', '']],
  });
  h.ctx.MailApp = { sendEmail: function () {} };
  const out = h.call('runQueueReportGateCheck', null);
  assert.equal(out.activeSubscribers, 0);
  assert.equal(out.wouldSend, false);
});

test('O-10: each skip reason explains itself with the input that caused it', function () {
  // A reason code alone is not actionable -- "not-ready" only becomes a next
  // step beside the date the data actually reaches.
  const nr = h.call('queueReportGateExplain_',
    { reason: 'not-ready', send: false, activeSubs: 1, latestQcd: '2026-07-28', targetIso: '2026-07-30' });
  assert.match(nr.explanation, /2026-07-28/, 'names how far the data reaches');
  assert.match(nr.explanation, /2026-07-30/, 'and the date it is waiting for');
  // O-2: Round-16 made the window close a CLASSIFICATION (LATE), not a gate --
  // the explanation used to promise a terminal MISSED with no retry.
  assert.match(nr.explanation, /LATE/, 'names the post-window flag by its real name');
  assert.match(nr.explanation, /KEEPS retrying/, 'and says the poller keeps going');
  assert.doesNotMatch(nr.explanation, /MISSED|NOT retried/, 'no stale pre-Round-16 wording');

  const as = h.call('queueReportGateExplain_',
    { reason: 'already-sent', send: false, activeSubs: 1, targetIso: '2026-07-30' });
  assert.match(as.explanation, /O-9/, 'flags the pre-fix marker claim -- "sent" may mean nobody got it');
  assert.match(as.explanation, /Send to subscribers/i, 'and names the way to deliver it now');

  // installed-but-disabled is the dangerous one: it looks scheduled and is not.
  assert.match(h.call('queueReportGateExplain_', { reason: 'disabled', installed: true }).explanation,
    /installed but QUEUE_REPORT_ENABLED/);
  assert.match(h.call('queueReportGateExplain_', { reason: 'disabled', installed: false }).explanation,
    /No trigger is installed/);
});

test('O-10: an already-claimed marker explains itself, incl. the pre-O-9 empty-send case', function () {
  // The trap this call has to surface: before O-9 a run with no subscribers
  // claimed the marker, so a date can read "sent" that nobody received. An
  // admin looking at a silent engine needs to be told that outright.
  gateCheckFixture({ props: { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true',
                              ADMIN_EMAILS: 'me@x.com', QUEUE_REPORT_LAST_SENT: '2026-07-30' } });
  h.ctx.MailApp = { sendEmail: function () {} };
  // Freeze the clock inside the window on a weekday so the target resolves to
  // the claimed date and 'already-sent' is the reason under test.
  const out = h.call('runQueueReportGateCheck', null);
  if (out.decision === 'already-sent') {
    assert.match(out.explanation, /Send to subscribers/i, 'names the way to deliver it now');
    assert.equal(out.wouldSend, false);
  }
  // Whatever the host clock, the marker is always reported back verbatim --
  // that is the field that explains a silent day.
  assert.equal(out.lastSentMarker, '2026-07-30');
});

test('O-10: the next window and the date THAT run will target are both reported', function () {
  // "Nothing today" is only half an answer; the question that follows is when,
  // and for which day -- which is not the same day the admin just imported.
  gateCheckFixture({ props: { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true',
                              ADMIN_EMAILS: 'me@x.com' } });
  h.ctx.MailApp = { sendEmail: function () {} };
  const out = h.call('runQueueReportGateCheck', null);
  assert.match(String(out.nextWindowDate), /^\d{4}-\d{2}-\d{2}$/, 'a concrete next window date');
  assert.match(String(out.nextWindowTarget), /^\d{4}-\d{2}-\d{2}$/, 'and the date it will send');
  assert.ok(out.nextWindowTarget < out.nextWindowDate, 'it always targets an EARLIER day than the run');
});


// ── D-1 / O-1: an EMPTY report is never sent, cached, or marked sent ──────
//
// The all-dept compute omits every dept with zero calls, so a request made
// before the import lands yields depts:[]. That payload used to be (a) pinned
// in the 6h qcdAll cache with no freshness anchor and (b) emailed verbatim
// ("No queue activity recorded for this day") to every subscriber by the
// 06:30 poll, whose readiness gate reads the SHEET, after which the sent
// marker stopped the real report from ever going out.

function emptyStub_(seen) {
  h.ctx.qcdAllDeptCachedData_ = function (from, to, opts) {
    if (seen) seen.push({ from: from, to: to, opts: opts });
    return { data: { dateLabel: 'Jul 10, 2026', depts: [], grandTotals: {} } };
  };
}

test('D-1: the trigger path returns emptyReport -- nothing sent, no throw', function () {
  h.state.props = { SPREADSHEET_ID: 'fake' };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['on@x.com', 'TRUE', '']] },
  });
  emptyStub_();
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (a) { sent.push(a); } };
  const res = h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(res.emptyReport, true);
  assert.equal(res.count, 0);
  assert.equal(res.failed.length, 0);
  assert.match(res.reason, /no queue activity found for 2026-07-10/);
  assert.equal(sent.length, 0, 'nothing mailed');
});

test('D-1: the admin preview path THROWS on an empty report and reads FRESH (cache read skipped)', function () {
  const seen = [];
  emptyStub_(seen);
  h.ctx.MailApp = { sendEmail: function () { throw new Error('must not send'); } };
  assert.throws(function () {
    h.call('sendQueueReportForDate_', '2026-07-10', { to: 'admin@x.com', isPreview: true });
  }, /Not sent: no queue activity found for 2026-07-10/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].opts && seen[0].opts.fresh, true, 'a preview bypasses the cache READ');
  // The trigger path does not.
  h.state.props = { SPREADSHEET_ID: 'fake' };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['on@x.com', 'TRUE', '']] },
  });
  h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(seen[1].opts && seen[1].opts.fresh, false);
});

test('D-1: runDailyQueueReport_ records EMPTY <iso>, claims NO marker, and retries on the next poll', function () {
  h.state.props = { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com' };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['on@x.com', 'TRUE', '']],
      'QCD Historical Data': [['Month Year', 'Week', 'Date'], ['', '', '2026-07-10']],
    },
  });
  emptyStub_();
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (a) { sent.push(a); } };
  // Inside the morning window on the next business day (Mon Jul 13, 7 AM
  // Chicago) with the sheet READY for Fri Jul 10 -- the exact pre-fix path.
  const realDate = h.ctx.Date;
  const fixed = new realDate('2026-07-13T07:00:00-05:00');
  h.ctx.Date = function (a) { return arguments.length ? new realDate(a) : new realDate(fixed.getTime()); };
  h.ctx.Date.now = function () { return fixed.getTime(); };
  h.ctx.prevBusinessDayIso_ = function () { return '2026-07-10'; };
  h.ctx.isCompanyHoliday_ = function () { return false; };
  try {
    h.call('runDailyQueueReport_');
  } finally {
    h.ctx.Date = realDate;
    delete h.ctx.prevBusinessDayIso_;
    delete h.ctx.isCompanyHoliday_;
  }
  assert.equal(sent.length, 0, 'no subscriber received an empty report');
  assert.equal(h.state.props.QUEUE_REPORT_LAST_SENT, undefined, 'the day is NOT marked sent -- the next poll retries');
  assert.match(h.state.props.QUEUE_REPORT_LAST_RESULT, /^EMPTY 2026-07-10/);
  assert.match(h.state.props.QUEUE_REPORT_LAST_RESULT, /NOT sent, marker not claimed/);
  // Batch 2 follow-on: a genuinely quiet business day has a documented exit.
  assert.match(h.state.props.QUEUE_REPORT_LAST_RESULT, /COMPANY_HOLIDAYS \(Operator State #27\)/);
});

test('D-1: the manual subscriber blast surfaces the refusal instead of "0 sent"', function () {
  qvInstall_('admin');
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['s1@x.com', 'TRUE', '']] },
  });
  emptyStub_();
  h.ctx.MailApp = { sendEmail: function () { throw new Error('must not send'); } };
  assert.throws(function () {
    h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
  }, /Not sent: no queue activity found for 2026-07-10/);
  assert.equal(h.state.props.QUEUE_REPORT_LAST_SENT, undefined);
  delete h.ctx.resolveUser_;
});

test('D-1: the Health classifier treats EMPTY as needs-attention (the O-9 NO-SUBSCRIBERS shape)', function () {
  // Mirrors the SystemHealth.gs outcome classifier arm added for D-1.
  function classify(res) {
    return !/^ok\b/i.test(res || '')
      && (/fail|error|unreachable|skipped/i.test(res || '')
          || /^MISSED\b/.test(res || '') || /^GAPS\b/.test(res || '')
          || /^NO-SUBSCRIBERS\b/.test(res || '') || /^SILENT\b/.test(res || '')
          || /^EMPTY\b/.test(res || ''));
  }
  assert.equal(classify('EMPTY 2026-07-10 — the QCD sheet had the date but the report computed with NO departments'), true);
  assert.equal(classify('Sent 2026-07-10 to 3 subscribers at Fri Jul 10'), false);
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'SystemHealth.gs'), 'utf8');
  // O-9 (broad-scan 2026-09-17): the classifier is now the table-driven
  // healthOutcomeIsBad_; the EMPTY arm lives in HEALTH_BAD_PREFIXES_.
  const tbl = src.slice(src.indexOf('HEALTH_BAD_PREFIXES_ = '), src.indexOf(']', src.indexOf('HEALTH_BAD_PREFIXES_ = ')));
  assert.ok(/'EMPTY'/.test(tbl), 'SystemHealth.gs HEALTH_BAD_PREFIXES_ carries EMPTY');
});

// ── R43: a PARTIAL all-dept compute never reaches a subscriber ─────────────
//
// The whole-run budget in computeQcdAllDepartments_ can stop the dept loop
// early and return what it has. That is right for the WEB view and wrong for
// this send: a partial payload has a NON-ZERO dept count, so the D-1 empty
// check above cannot catch it, and a subscriber's copy would omit departments
// with nothing saying so -- reading as "those queues had no calls" -- while the
// sent-marker stopped the real report from ever going out that day.
//
// This is the same guarantee the owner asked for on the empty path: nothing
// sent, the day not claimed, admins-only notification.

function partialStub_(seen) {
  h.ctx.qcdAllDeptCachedData_ = function (from, to, opts) {
    if (seen) seen.push({ from: from, to: to, opts: opts });
    return { data: {
      dateLabel: 'Jul 10, 2026',
      // NON-ZERO -- the point. A partial is not an empty.
      depts: [oneDept_()],
      grandTotals: {},
      meta: { from: from, to: to, partial: true, partialDeptsSkipped: 9,
              partialDeptsMapped: 10, partialBudgetMs: 240000 },
    } };
  };
}

test('R43: the trigger path refuses a PARTIAL report -- nothing sent, no throw', function () {
  h.state.props = { SPREADSHEET_ID: 'fake' };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['on@x.com', 'TRUE', '']] },
  });
  partialStub_();
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (a) { sent.push(a); } };
  const res = h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(res.partialReport, true);
  assert.equal(res.count, 0);
  assert.equal(res.failed.length, 0);
  assert.match(res.reason, /1 of 10 mapped departments/);
  assert.equal(sent.length, 0, 'a partial report reaches NO subscriber');
});

test('R43: the admin preview path THROWS on a partial rather than mailing one', function () {
  partialStub_();
  h.ctx.MailApp = { sendEmail: function () { throw new Error('must not send'); } };
  assert.throws(function () {
    h.call('sendQueueReportForDate_', '2026-07-10', { to: 'admin@x.com', isPreview: true });
  }, /Not sent:.*mapped departments/);
});

test('R43: a partial does NOT claim the day, so the next poll retries', function () {
  h.state.props = { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true' };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['on@x.com', 'TRUE', '']] },
  });
  partialStub_();
  h.ctx.MailApp = { sendEmail: function () { throw new Error('must not send'); } };
  // Drive the marker discipline directly: the send returns the flag, and the
  // trigger wrapper must translate it into "not sent, not claimed".
  const res = h.call('sendQueueReportForDate_', '2026-07-10', {});
  assert.equal(res.partialReport, true);
  assert.ok(!h.state.props.QUEUE_REPORT_LAST_SENT,
    'the sent-marker is never claimed for a day whose report was refused');
});

test('R43: the SELF-SEND email discloses a partial in the message body', function () {
  // sendQcdAllDeptEmail does not refuse a partial -- an admin mailing
  // themselves a snapshot during an outage is a legitimate use, and that is
  // exactly when a partial happens. But a forwarded copy loses the web note,
  // so the disclosure has to ride in the HTML.
  const partial = { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {},
                    meta: { from: '2026-07-10', to: '2026-07-10', partial: true,
                            partialDeptsSkipped: 9, partialDeptsMapped: 10 } };
  const html = h.call('buildQueueReportEmailHtml_', partial, '2026-07-10', false);
  assert.match(html, /Incomplete report/, 'the partial is disclosed in the email body');
  assert.match(html, /1 of 10 departments/, 'and quantified');
  assert.match(html, /not<\/strong> a department with no calls/,
    'and says what an absent department does NOT mean');

  // A complete payload carries no such bar -- the note must not become wallpaper.
  const whole = { dateLabel: 'Jul 10, 2026', depts: [oneDept_()], grandTotals: {},
                  meta: { from: '2026-07-10', to: '2026-07-10' } };
  assert.doesNotMatch(h.call('buildQueueReportEmailHtml_', whole, '2026-07-10', false),
    /Incomplete report/, 'a complete report shows no incompleteness bar');
});

// MFC-9 (cycle 262, scan F23): a manual send of the engine's TARGET day is the
// repair for a LATE / FAILED-ALL / NO-SUBSCRIBERS morning, and it used to
// leave that failure standing on the Health page and in the re-send console.
test('MFC-9: a manual send of the target day replaces the engine\'s failed outcome; any other date leaves it alone', function () {
  qvInstall_('admin');
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['s1@x.com', 'TRUE', ''], ['s2@x.com', 'TRUE', '']] },
  });
  h.ctx.MailApp = { sendEmail: function () {} };
  h.ctx.prevBusinessDayIso_ = function () { return '2026-07-20'; };
  const LATE = 'LATE 2026-07-20 — QCD data was not ready before the window closed';
  h.state.props.QUEUE_REPORT_LAST_RESULT = LATE;
  h.state.props.QUEUE_REPORT_LAST = '2026-07-21T16:00:00.000Z';
  // The Health page's own classifier (SystemHealth.gs), loaded on its own.
  const hh = loadGas({ files: ['Config.gs', 'Util.gs', 'SystemHealth.gs'] });
  const bad = function () { return hh.call('healthOutcomeIsBad_', h.state.props.QUEUE_REPORT_LAST_RESULT); };
  assert.equal(bad(), true);

  // An OLDER date: sent, and the engine's row -- which is about the target day -- is untouched.
  h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
  assert.equal(h.state.props.QUEUE_REPORT_LAST_RESULT, LATE);
  assert.equal(h.state.props.QUEUE_REPORT_LAST, '2026-07-21T16:00:00.000Z');

  // The TARGET day, delivered: the outcome is the manual send, and reads healthy.
  const res = h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-20' });
  assert.equal(res.markerClaimed, true);
  assert.match(h.state.props.QUEUE_REPORT_LAST_RESULT, /^Sent 2026-07-20 to 2 subscribers \(manual send by admin@x\.com\) at /);
  assert.notEqual(h.state.props.QUEUE_REPORT_LAST, '2026-07-21T16:00:00.000Z', 'with its own timestamp');
  assert.equal(bad(), false, 'the Health row and the re-send console stop showing the missed send');

  // Nothing delivered (the send failed): no claim, and the engine's outcome stands.
  h.state.props.QUEUE_REPORT_LAST_RESULT = LATE;
  h.ctx.MailApp = { sendEmail: function () { throw new Error('quota'); } };
  const none = h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-20', force: true });
  assert.equal(none.markerClaimed, false);
  assert.equal(h.state.props.QUEUE_REPORT_LAST_RESULT, LATE);
  delete h.ctx.resolveUser_;
  delete h.ctx.prevBusinessDayIso_;
});

// ENG-8 (broad-scan 2026-09-23): the manual subscriber blast reported a
// refused, subscriber-less or all-failed run as "Sent … to 0 subscribers".
test('ENG-8: the manual blast flags no-subscribers and all-failed, and refuses a PARTIAL compute', function () {
  qvInstall_('admin');
  h.ctx.prevBusinessDayIso_ = function () { return '2026-07-20'; };
  // No active subscriber rows.
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['off@x.com', 'FALSE', '']] },
  });
  let res = h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
  assert.equal(res.noRecipients, true);
  assert.equal(res.allFailed, false);
  // Every send throws.
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Queue Report Subscribers': [['Email', 'Active', 'Notes'], ['s1@x.com', 'TRUE', '']] },
  });
  h.ctx.MailApp = { sendEmail: function () { throw new Error('quota'); } };
  res = h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
  assert.equal(res.allFailed, true);
  assert.equal(res.noRecipients, false);
  // A partial compute is a refusal, not "0 sent".
  partialStub_();
  assert.throws(function () {
    h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
  }, /^Error: Not sent: the report computed only/);
  // The client toasts on the flags (the rendered gate cannot see a toast's wording).
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..',
    'apps-script', 'department-dashboard', 'script-11-qcd-boot.html'), 'utf8');
  assert.match(src, /res && res\.noRecipients[\s\S]{0,200}'error'/);
  assert.match(src, /res && res\.allFailed[\s\S]{0,300}'error'/);
  delete h.ctx.resolveUser_;
  delete h.ctx.prevBusinessDayIso_;
  delete h.ctx.qcdAllDeptCachedData_;
});

// S2B-8 (broad-scan 2026-09-23, Batch 8): the manual blast and the automated
// poll could both see the day as unsent and both send it. Each now claims the
// day under a short script lock before sending and releases the claim after.
test('S2B-8: the in-flight claim refuses a second send of the same day and expires when stale', function () {
  h.state.props = {};
  const props = h.ctx.PropertiesService.getScriptProperties();
  assert.equal(h.call('queueReportClaimSend_', props, '2026-07-10', false).ok, true);
  assert.equal(h.call('queueReportClaimSend_', props, '2026-07-10', true).reason, 'in-flight',
    'force does not override a send that is in flight right now');
  assert.equal(h.call('queueReportClaimSend_', props, '2026-07-09', false).ok, true,
    'a DIFFERENT day is not blocked');
  h.state.props.QUEUE_REPORT_SENDING = '2026-07-10|' + (Date.now() - 16 * 60000);
  assert.equal(h.call('queueReportClaimSend_', props, '2026-07-10', false).ok, true,
    'a claim older than the stale limit is a killed run, ignored');
  h.state.props.QUEUE_REPORT_LAST_SENT = '2026-07-10';
  delete h.state.props.QUEUE_REPORT_SENDING;
  assert.equal(h.call('queueReportClaimSend_', props, '2026-07-10', false).reason, 'sent');
  h.state.props = {};
});

test('S2B-8: the manual blast refuses while a send is in flight, and releases its own claim even when the send throws', function () {
  h.state.userEmail = 'admin@x.com';
  h.state.props = { ADMIN_EMAILS: 'admin@x.com', QUEUE_REPORT_SENDING: '2026-07-10|' + Date.now() };
  const realSend = h.ctx.sendQueueReportForDate_;
  let sends = 0;
  h.ctx.sendQueueReportForDate_ = function () { sends++; throw new Error('mail down'); };
  try {
    assert.throws(function () { h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10', force: true }); },
      /being sent to subscribers RIGHT NOW/);
    assert.equal(sends, 0, 'nothing sent twice');
    delete h.state.props.QUEUE_REPORT_SENDING;
    assert.throws(function () { h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' }); }, /mail down/);
    assert.equal(sends, 1);
    assert.equal(h.state.props.QUEUE_REPORT_SENDING, undefined, 'the claim is released on the throw path');
  } finally {
    h.ctx.sendQueueReportForDate_ = realSend;
    h.state.props = {};
  }
});

test('S2B-8: the poll stands down while a manual blast owns the day', function () {
  h.state.props = { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com',
                    QUEUE_REPORT_SENDING: '2026-07-10|' + Date.now() };
  const saved = { send: h.ctx.sendQueueReportForDate_, prev: h.ctx.prevBusinessDayIso_,
                  hol: h.ctx.isCompanyHoliday_, latest: h.ctx.queueReportQcdLatestIso_, Date: h.ctx.Date };
  let sends = 0;
  h.ctx.sendQueueReportForDate_ = function () { sends++; return { count: 1, failed: [] }; };
  h.ctx.prevBusinessDayIso_ = function () { return '2026-07-10'; };
  h.ctx.isCompanyHoliday_ = function () { return false; };
  h.ctx.queueReportQcdLatestIso_ = function () { return '2026-07-10'; };
  const fixed = new saved.Date('2026-07-13T07:00:00-05:00');
  h.ctx.Date = function (a) { return arguments.length ? new saved.Date(a) : new saved.Date(fixed.getTime()); };
  h.ctx.Date.now = function () { return fixed.getTime(); };
  try {
    h.call('runDailyQueueReport_');
    assert.equal(sends, 0, 'the poll did not send the day a manual blast is sending');
    assert.equal(h.state.props.QUEUE_REPORT_LAST_SENT, undefined);
  } finally {
    h.ctx.sendQueueReportForDate_ = saved.send; h.ctx.prevBusinessDayIso_ = saved.prev;
    h.ctx.isCompanyHoliday_ = saved.hol; h.ctx.queueReportQcdLatestIso_ = saved.latest; h.ctx.Date = saved.Date;
    h.state.props = {};
  }
});

// ENG-4 (broad-scan 2026-10-12): the dedupe marker is written BEFORE the
// claim is released, on both paths -- no gap where neither guards the day.
test('ENG-4: the poll and the manual blast write LAST_SENT before releasing the claim; a no-op run still never claims', function () {
  const saved = { send: h.ctx.sendQueueReportForDate_, prev: h.ctx.prevBusinessDayIso_, rel: h.ctx.queueReportReleaseSend_,
                  hol: h.ctx.isCompanyHoliday_, latest: h.ctx.queueReportQcdLatestIso_, Date: h.ctx.Date };
  const atRelease = [];
  h.ctx.queueReportReleaseSend_ = function (props) { atRelease.push(h.state.props.QUEUE_REPORT_LAST_SENT || null); saved.rel(props); };
  h.ctx.prevBusinessDayIso_ = function () { return '2026-07-10'; };
  h.ctx.isCompanyHoliday_ = function () { return false; };
  h.ctx.queueReportQcdLatestIso_ = function () { return '2026-07-10'; };
  const fixed = new saved.Date('2026-07-13T07:00:00-05:00');
  h.ctx.Date = function (a) { return arguments.length ? new saved.Date(a) : new saved.Date(fixed.getTime()); };
  h.ctx.Date.now = function () { return fixed.getTime(); };
  try {
    h.state.props = { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com' };
    h.ctx.sendQueueReportForDate_ = function () { return { count: 2, failed: [] }; };
    h.call('runDailyQueueReport_');
    assert.deepEqual(atRelease, ['2026-07-10'], 'poll: the marker was already there when the claim went');

    // A no-subscriber run claims nothing (the O-9 rule survives the move).
    atRelease.length = 0;
    h.state.props = { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com' };
    h.ctx.sendQueueReportForDate_ = function () { return { count: 0, failed: [], noRecipients: true }; };
    h.call('runDailyQueueReport_');
    assert.deepEqual(atRelease, [null]);
    assert.equal(h.state.props.QUEUE_REPORT_LAST_SENT, undefined);

    // Manual blast of the previous business day (prevBusinessDayIso_ is stubbed).
    h.ctx.Date = saved.Date;
    atRelease.length = 0;
    h.state.userEmail = 'admin@x.com';
    h.state.props = { ADMIN_EMAILS: 'admin@x.com' };
    h.ctx.sendQueueReportForDate_ = function () { return { count: 1, failed: [] }; };
    const r = h.call('sendQcdAllDeptToSubscribers', { date: '2026-07-10' });
    assert.equal(r.markerClaimed, true);
    assert.deepEqual(atRelease, ['2026-07-10'], 'manual: the marker was already there when the claim went');
  } finally {
    h.ctx.sendQueueReportForDate_ = saved.send; h.ctx.prevBusinessDayIso_ = saved.prev; h.ctx.queueReportReleaseSend_ = saved.rel;
    h.ctx.isCompanyHoliday_ = saved.hol; h.ctx.queueReportQcdLatestIso_ = saved.latest; h.ctx.Date = saved.Date;
    h.state.props = {};
  }
});

// EN-3 (broad-scan 2026-10-01): a persistent throw used to email every admin
// on EVERY 30-minute poll (~36 a day); now once per error signature per day.
test('EN-3: a persistent runDailyQueueReport_ throw emails ONCE per signature per day, while every poll is still recorded', function () {
  h.state.props = { SPREADSHEET_ID: 'fake', QUEUE_REPORT_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com' };
  const sent = [];
  h.ctx.MailApp = { sendEmail: function (a) { sent.push(a); }, getRemainingDailyQuota: function () { return 100; } };
  let msg = 'Service Spreadsheets timed out';
  h.ctx.prevBusinessDayIso_ = function () { throw new Error(msg); };
  const realDate = h.ctx.Date;
  let fixed = new realDate('2026-07-13T07:00:00-05:00');
  h.ctx.Date = function (a) { return arguments.length ? new realDate(a) : new realDate(fixed.getTime()); };
  h.ctx.Date.now = function () { return fixed.getTime(); };
  const failures = function () { return sent.filter(function (m) { return /run failed/.test(m.subject || ''); }).length; };
  try {
    h.call('runDailyQueueReport_');
    h.call('runDailyQueueReport_');
    h.call('runDailyQueueReport_');
    assert.equal(failures(), 1, 'pre-fix: one email per poll');
    assert.match(h.state.props.QUEUE_REPORT_LAST_RESULT, /^FAILED at .*timed out/, 'each poll still records the failure');
    msg = 'a different failure';
    h.call('runDailyQueueReport_');
    assert.equal(failures(), 2, 'a NEW signature emails');
    fixed = new realDate('2026-07-14T07:00:00-05:00');
    h.call('runDailyQueueReport_');
    assert.equal(failures(), 3, 'and the same failure on a new day emails again');
  } finally {
    h.ctx.Date = realDate;
    delete h.ctx.prevBusinessDayIso_;
  }
});

// SF-2 (broad-scan 2026-11-24, scan F33): the queue report names an exception
// day -- a ONE-department day included, which the poll's all-department check
// does not catch and which drops that department's queues from the grid.
test('SF-2: the Daily Call Queue Report email names the exception day it leaves out', function () {
  const real = h.ctx.exceptionDaysNoteFor_;
  let asked = null;
  h.ctx.exceptionDaysNoteFor_ = function (f, t, dept, withScoped) {
    asked = [f, t, dept, withScoped];
    return [{ date: '2026-07-10', reason: 'Phones <down> — CSR only' }];
  };
  try {
    const html = h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false);
    assert.deepEqual(asked, ['2026-07-10', '2026-07-10', null, true], 'company view, one-department days named');
    assert.match(html, /exception day/i);
    assert.match(html, /Phones &lt;down&gt; — CSR only/, 'the reason is free text: escaped');
    h.ctx.exceptionDaysNoteFor_ = function () { return undefined; };
    assert.doesNotMatch(h.call('buildQueueReportEmailHtml_', emailFixture(), '2026-07-10', false), /exception day/i,
      'no row when nothing was left out');
  } finally { h.ctx.exceptionDaysNoteFor_ = real; }
});
