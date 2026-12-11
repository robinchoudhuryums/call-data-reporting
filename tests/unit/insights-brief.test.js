'use strict';

// UX-2 (owner 2026-10-13): the Insights ranked brief. The rules came from
// probeBriefThresholds (Operator State #76) and are recorded in
// docs/next-steps.md "UX-2 RULED":
//   - top line: the dept answer target + its amber band (answerTierCls_);
//   - queue health: red at a window abandon rate of 4.00% or more; amber for a
//     violation day, or an avg answer 1.5x the queue's OWN prior-3-month
//     median (judged only at 5+ calls a day); green otherwise;
//   - agents (MD1, owner 2026-11-20): amber = someone is behind the team,
//     green = nobody is; the direction of change ("slipping") is not read, so
//     there is no red tier for now and an on-par agent is never named;
//   - trend: the latest WHOLE month vs the average of the 3 before it -- red
//     at 12+ points down, amber 8 to 12 down, green 8+ up;
//   - callbacks: always grey (no standard yet); team detail rides the Team
//     row with the agents since BR-4, and the trend since TT-1 -- where the
//     two disagree the TREND's verdict leads and sets the row's tier;
//   - ranking: red, amber, green, grey; ties in the fixed section order.
// The client rules are PURE functions lifted out of script-8-insights.html
// (the date-presets.test.js technique); the queue-wait verdict is server-side
// (InsightsReport.gs::insQueueWaitVerdict_), driven here through the real
// computeQcdReport_.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const DIR = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');

function extractFn(file, name) {
  const text = fs.readFileSync(path.join(DIR, file), 'utf8');
  const start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' is missing from ' + file);
  const open = text.indexOf('{', start);
  let depth = 0, end = -1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  // eslint-disable-next-line no-new-func
  return new Function('return (' + text.slice(start, end) + ');')();
}

const F = 'script-8-insights.html';
const topTier = extractFn(F, 'insBriefTopTier_');
const queueV = extractFn(F, 'insBriefQueue_');
const agentsV = extractFn(F, 'insBriefAgents_');
const trendV = extractFn(F, 'insBriefTrend_');
const shade = extractFn(F, 'insTrendShade_');
const rank = extractFn(F, 'insBriefRank_');

test('top line: the answer-target tier classes map to the brief colours', function () {
  assert.equal(topTier(' bm-target'), 'green');
  assert.equal(topTier(' bm-watch'), 'amber');
  assert.equal(topTier(' bm-bad'), 'red');
  assert.equal(topTier(''), 'grey');
});

test('owner 2026-10-28: a manager (team-average excluded) is never the agent the Team detail text quotes', function () {
  const exempt = extractFn(F, 'insIsExempt_');
  const src = fs.readFileSync(path.join(DIR, F), 'utf8');
  const i = src.indexOf('function insBriefTopShare_(');
  let depth = 0, end = -1;
  for (let k = src.indexOf('{', i); k < src.length; k++) {
    if (src[k] === '{') depth++; else if (src[k] === '}') { depth--; if (depth === 0) { end = k + 1; break; } }
  }
  // eslint-disable-next-line no-new-func
  const topShare = new Function('insIsExempt_', 'return (' + src.slice(i, end) + ');')(exempt);
  const card = (name, a, ex) => ({ name: name, excludedFromTeamAvg: !!ex, metrics: { answered: { val: a } } });
  const data = { meta: { answeredDeptTotal: 1000 }, agentData: [card('Mia Manager', 500, true), card('Ann', 300), card('Bob', 200)] };
  assert.deepEqual(JSON.parse(JSON.stringify(topShare(data))), { name: 'Ann', pct: 30 }, 'the manager is skipped; the share stays of the whole dept');
  data.agentData[0].excludedFromTeamAvg = false;
  assert.equal(topShare(data).name, 'Mia Manager');
});

test('queue health (owner 2026-10-28): 1 to 3 violation days is a lighter green, 4 or more amber', function () {
  const q = function (name, pct, viol) { return { queue: name, totalCalls: 100, abandonedPct: pct, violations: viol, wait: null }; };
  assert.equal(queueV({ perQueue: [q('A_Q_A', 2, 0)] }, 4).tier, 'green');
  for (const n of [1, 2, 3]) {
    const v = queueV({ perQueue: [q('A_Q_A', 2, n), q('A_Q_B', 1, 0)] }, 4);
    assert.equal(v.tier, 'fade', n + ' violation day(s)');
    assert.match(v.text, new RegExp('A_Q_A had ' + n + ' violation day'));
  }
  assert.equal(queueV({ perQueue: [q('A_Q_A', 3, 4)] }, 4).tier, 'amber', '4 violation days');
  assert.equal(queueV({ perQueue: [q('A_Q_A', 3, 2), q('A_Q_B', 3, 5)] }, 4).tier, 'amber', 'judged by the worst queue');
  assert.equal(queueV({ perQueue: [q('A_Q_A', 3, 2)].map((x) => Object.assign(x, { wait: { flagged: true, ratio: 1.6, avgAnswerSec: 40, ownMedianSec: 25 } })) }, 4).tier,
    'amber', 'a slow queue stays amber whatever its violation days');
  assert.deepEqual(rank([{ key: 'callbacks', tier: 'green' }, { key: 'queue', tier: 'fade' }, { key: 'agents', tier: 'amber' }]).map((r) => r.key),
    ['agents', 'queue', 'callbacks'], 'fade ranks between amber and green');
});

test('queue health: 4.00% is red, 4+ violation days or a slow queue is amber, else green', function () {
  const q = function (name, pct, viol, wait) {
    return { queue: name, totalCalls: 100, abandonedPct: pct, violations: viol, wait: wait || null };
  };
  let v = queueV({ perQueue: [q('A_Q_A', 4.0, 1), q('A_Q_B', 6.1, 2)] }, 4);
  assert.equal(v.tier, 'red', 'exactly 4.00% breaks the standard (QO-2)');
  assert.match(v.text, /A_Q_B abandoned 6\.1% \(limit 4%\) \(\+1 more\)/, 'worst queue named first');
  v = queueV({ perQueue: [q('A_Q_A', 3.99, 4)] }, 4);
  assert.equal(v.tier, 'amber');
  assert.match(v.text, /A_Q_A had 4 violation days/);
  v = queueV({ perQueue: [q('A_Q_A', 1, 0, { flagged: true, ratio: 1.6, avgAnswerSec: 40, ownMedianSec: 25 })] }, 4);
  assert.equal(v.tier, 'amber', 'a queue answering 1.5x+ slower than its own norm');
  assert.match(v.text, /40s on average, 1\.6x its usual 25s/);
  v = queueV({ perQueue: [q('A_Q_A', 1, 0, { flagged: false, ratio: 2, eligible: false })] }, 4);
  assert.equal(v.tier, 'green', 'an unflagged (too-small) queue never turns amber');
  assert.equal(queueV(null, 4).tier, 'grey');
  assert.equal(queueV({ unmapped: true }, 4).tier, 'grey');
  assert.match(queueV({ unmapped: true }, 4).text, /No queues mapped/, 'a config gap stays visible as a grey row');
  assert.equal(queueV({ error: true }, 4).tier, 'grey');
  assert.equal(queueV({ perQueue: [{ queue: 'A_Q_A', totalCalls: 0, abandonedPct: 50 }] }, 4).tier, 'grey',
    'a queue with no calls in the window is not judged');
});

test('agents (MD1): amber when anyone is behind the team, green otherwise -- the direction of change is never read', function () {
  const r = function (name, standing, trend, judged) {
    return { name: name, standing: standing, trend: trend, judged: judged !== false };
  };
  // Behind is amber whatever the trend: there is no red tier for now.
  let v = agentsV([r('Ann', 'attention', 'regressed'), r('Bo', 'steady', 'mixed'), r('Cy', 'strong', 'improved')]);
  assert.equal(v.tier, 'amber', 'behind and down on last period is amber, not red');
  assert.equal(v.text, 'Ann (behind)');
  assert.deepEqual([v.red.length, v.amber.length], [0, 1]);
  v = agentsV([r('Ann', 'attention', 'improved'), r('Bo', 'steady', 'mixed')]);
  assert.equal(v.tier, 'amber', 'behind but improving');
  // On par or ahead and down on last period: not named, not counted, green.
  v = agentsV([r('Ann', 'steady', 'regressed'), r('Bo', 'steady', 'mixed')]);
  assert.equal(v.tier, 'green', 'on par and down on last period is no longer flagged');
  assert.equal(v.text, 'Nobody is behind the team average');
  assert.equal(v.amber.length, 0);
  v = agentsV([r('Ann', 'strong', 'regressed'), r('Bo', 'steady', 'regressed')]);
  assert.equal(v.tier, 'green');
  // The same rows with every trend swapped read the same: the trend is not an input.
  const a1 = agentsV([r('Ann', 'attention', 'regressed'), r('Bo', 'steady', 'regressed'), r('Cy', 'strong', 'regressed')]);
  const a2 = agentsV([r('Ann', 'attention', 'improved'), r('Bo', 'steady', 'improved'), r('Cy', 'strong', 'improved')]);
  assert.deepEqual([a1.tier, a1.text], [a2.tier, a2.text]);
  assert.ok(!/slip/i.test(JSON.stringify([a1, a2, v])), 'the word never reaches the row');
  assert.equal(agentsV([r('Ann', 'attention', 'regressed'), r('Bo', 'steady', 'mixed', false)]).tier, 'grey',
    'fewer than 2 judged agents is not enough to compare');
  const many = ['A', 'B', 'C', 'D', 'E'].map(function (n) { return r(n, 'attention', 'mixed'); });
  assert.match(agentsV(many).text, /^A \(behind\), B \(behind\), C \(behind\) \+2 more$/, 'the list is capped at three names');
});

test('MD1: the card pill shows only an improvement; the section head counts behind and on track, nothing else', function () {
  const text = fs.readFileSync(path.join(DIR, F), 'utf8');
  // insTrendPill_ leans on escapeHtml (a client global): give it one.
  const start = text.indexOf('function insTrendPill_(');
  const end = text.indexOf('\n  }\n', start) + 5;
  // eslint-disable-next-line no-new-func
  const pill = new Function('escapeHtml', 'return (' + text.slice(start, end) + ');')(function (x) { return String(x); });
  assert.match(pill('improved'), /^<span class="ins-trend-pill ins-trend-up gloss" title="[^"]+">▲ Improving<\/span>$/);
  assert.equal(pill('regressed'), '', 'a drop gets no pill');
  assert.equal(pill('mixed'), '', 'nor does a mixed period -- "Steady" on a drop would be untrue');
  assert.equal(pill(undefined), '');
  assert.ok(!/slip/i.test(pill('improved')), 'the hover text does not name it either');
  // The fold head: two counts that add up to the judged agents.
  const head = text.slice(text.indexOf('function insSyncFoldHeads_('), text.indexOf("var dHead = $('ins-detail-fold-head');"));
  assert.match(head, /behind \+ ' behind the team · ' \+ onTrack \+ ' on track'/);
  assert.ok(!/slipping|regressed/.test(head.replace(/\/\/[^\n]*/g, '')), 'no third count');
  // No user-visible "Slipping" / "slipping" string is left in the client or the page.
  ['script-8-insights.html', 'script-6-ir.html', 'dashboard.html'].forEach(function (f) {
    const src = fs.readFileSync(path.join(DIR, f), 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
    assert.ok(!/slipping/i.test(src), f + ' still shows the word outside a comment');
  });
  // The sort that orders by it stays (owner: it only orders the list).
  assert.match(fs.readFileSync(path.join(DIR, 'dashboard.html'), 'utf8'), /<option value="regressors">Biggest regressors<\/option>/);
});

test('trend: latest WHOLE month vs its prior 3-month average, 8 / 12 point bands', function () {
  const m = function (month, pct) { return { month: month, pct: pct, rung: 100 }; };
  const base = [m('2026-05', 90), m('2026-06', 90), m('2026-07', 90)];
  assert.equal(trendV(base.concat([m('2026-08', 78)]), '2026-08-31').tier, 'red', '12 down is red');
  assert.equal(trendV(base.concat([m('2026-08', 82)]), '2026-08-31').tier, 'amber', '8 down is amber');
  assert.equal(trendV(base.concat([m('2026-08', 82.1)]), '2026-08-31').tier, 'grey', 'just under 8 down is grey');
  assert.equal(trendV(base.concat([m('2026-08', 98)]), '2026-08-31').tier, 'green', '8 up is green');
  const v = trendV(base.concat([m('2026-08', 85.2)]), '2026-08-31');
  assert.equal(v.change, -4.8);
  assert.equal(v.text, 'Aug answer rate 85.2%, 4.8 pts below its prior 3-month average');
  // A window ending part-way through September judges August, not September.
  const partial = trendV(base.concat([m('2026-08', 78), m('2026-09', 99)]), '2026-09-15');
  assert.equal(partial.month, '2026-08');
  assert.equal(partial.tier, 'red');
  assert.equal(trendV(base.concat([m('2026-08', 78), m('2026-09', 99)]), '2026-09-30').month, '2026-09',
    'a window ending on the last day makes that month whole');
  assert.equal(trendV(base, '2026-07-31').tier, 'grey', 'fewer than 4 whole months');
  assert.equal(trendV([m('2026-05', 90), { month: '2026-06', pct: 0, rung: 0 }, m('2026-07', 90), m('2026-08', 70)], '2026-08-31').tier,
    'grey', 'a prior month with no calls cannot anchor the average');
});

test('trend shading: neutral within 2 points, full colour at 15', function () {
  assert.equal(shade(1.9).t, 0);
  assert.equal(shade(-2).t, 0);
  assert.equal(shade(15).t, 1);
  assert.equal(shade(-30).t, 1);
  assert.equal(shade(8.5).t, 0.5);
  assert.equal(shade(-8.5).dir, 'down');
  assert.equal(shade(null).t, 0);
});

test('ranking: red, amber, green, grey; ties in the fixed section order', function () {
  const out = rank([
    { key: 'outbound', tier: 'grey' }, { key: 'agents', tier: 'amber' },
    { key: 'queue', tier: 'amber' }, { key: 'callbacks', tier: 'grey' }, { key: 'x', tier: 'red' },
  ]).map(function (r) { return r.key; });
  assert.deepEqual(out, ['x', 'queue', 'agents', 'outbound', 'callbacks']);
});

test('BR-4: one Team row -- the agents verdict, then talk time per call; it mounts the agent cards, then the team detail', function () {
  const teamText = extractFn(F, 'insBriefTeamText_');
  assert.equal(teamText('Nobody is behind the team average', { att: { val: 181, formatted: '0:03:01' } }),
    'Nobody is behind the team average · talk time 0:03:01 per call');
  assert.equal(teamText('Ann (behind)', { att: { val: 0, formatted: '0:00:00' } }), 'Ann (behind)');
  assert.equal(teamText('Ann (behind)', {}), 'Ann (behind)');
  const src = fs.readFileSync(path.join(DIR, F), 'utf8');
  const tgt = src.slice(src.indexOf('var INS_BRIEF_TARGET_ = {'), src.indexOf('};', src.indexOf('var INS_BRIEF_TARGET_ = {')));
  // TT-1 put the Trends fold ahead of them (brief-accordion.test.js pins it).
  assert.match(tgt, /agents:\s*\{\s*ids:\s*\['ins-trend-fold',\s*'ins-agents-fold',\s*'ins-team-detail'\],\s*label:\s*'Team'\s*\}/);
  assert.doesNotMatch(tgt, /\bdetail:/, 'no separate Team detail row');
  assert.doesNotMatch(src, /key:\s*'detail'/, 'the brief builds no detail row');
});

test('TT-1: the Team row carries the trend, and where trend and agents disagree the TREND wins', function () {
  const src = fs.readFileSync(path.join(DIR, F), 'utf8');
  const body = function (name) {
    const start = src.indexOf('function ' + name + '(');
    let depth = 0, i = src.indexOf('{', start);
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
  };
  // eslint-disable-next-line no-new-func
  const row = new Function(body('insBriefTeamText_') + '\nreturn (' + body('insBriefTeamRow_') + ');')();
  const ts = { att: { val: 181, formatted: '0:03:01' } };
  const tr = function (tier, change) { return { tier: tier, change: change, text: 'Nov answer rate 80.0%, ' + Math.abs(change) + ' pts ' + (change < 0 ? 'below' : 'above') + ' its prior 3-month average' }; };
  const behind = { tier: 'amber', text: 'Ann (behind)' };
  const nobody = { tier: 'green', text: 'Nobody is behind the team average' };
  // A judged trend leads and sets the tier -- including over an amber agents verdict.
  let r = row(behind, tr('green', 9), ts);
  assert.equal(r.tier, 'green', 'a green trend wins over someone behind');
  assert.equal(r.text, 'Nov answer rate 80.0%, 9 pts above its prior 3-month average · Ann (behind) · talk time 0:03:01 per call');
  assert.equal(row(nobody, tr('red', -13), ts).tier, 'red', 'a red trend wins over nobody behind');
  assert.equal(row(nobody, tr('amber', -9), {}).text.indexOf('Nov answer rate'), 0, 'the trend leads the text');
  // No trend signal: the agents verdict leads and sets it; a judged in-band trend follows.
  r = row(behind, tr('grey', -2), ts);
  assert.equal(r.tier, 'amber');
  assert.equal(r.text, 'Ann (behind) · Nov answer rate 80.0%, 2 pts below its prior 3-month average · talk time 0:03:01 per call');
  r = row(nobody, { tier: 'grey', change: null, text: 'Not enough whole months to judge the trend' }, ts);
  assert.equal(r.tier, 'green');
  assert.equal(r.text, 'Nobody is behind the team average · talk time 0:03:01 per call', 'a trend too short to judge says nothing here');
  assert.equal(row({ tier: 'grey', text: 'Too few agents with enough calls to compare' }, tr('grey', 1), {}).tier, 'grey');
  // The render builds the row from it.
  assert.match(body('insRenderBrief_'), /var teamV = insBriefTeamRow_\(agentsV, trendV, ts\);[\s\S]*?\{ key: 'agents', tier: teamV\.tier, text: teamV\.text \}/);
});

test('--caution (the brief amber) is defined at every site --stale is, with the same values', function () {
  const css = fs.readFileSync(path.join(DIR, 'styles.html'), 'utf8');
  const vals = function (name) {
    return (css.match(new RegExp('^\\s*' + name + ':\\s*([^;]+);', 'gm')) || [])
      .map(function (l) { return l.replace(/^\s*[^:]+:\s*/, '').replace(/;$/, '').trim(); });
  };
  assert.deepEqual(vals('--caution'), vals('--stale'));
  assert.deepEqual(vals('--caution-soft'), vals('--stale-soft'));
  assert.ok(vals('--caution').length >= 5);
  assert.match(css, /\.ins-brief--amber \{ border-left-color: var\(--caution\); \}/, 'amber rows use --caution');
  assert.match(css, /\.ins-brief--red\s+\{ border-left-color: var\(--warn\); \}/, 'red rows use --warn');
  assert.match(css, /#insights-results\.ins-has-brief #ins-headline \{ display: none !important; \}/,
    'the headline hides only while the brief shows (BRF-1: for any role)');
});

test('the brief container carries no data-admin-only (BRF-1: insBriefActive_ decides who sees it)', function () {
  const html = fs.readFileSync(path.join(DIR, 'dashboard.html'), 'utf8');
  assert.match(html, /<div id="ins-brief" class="ins-brief" style="display:none;"/);
});

// ── Server: the queue-wait verdict ───────────────────────────────────────────

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'DeptConfig.gs', 'NeonRead.gs',
          'QCDReport.gs', 'InsightsReport.gs'],
  capture: ['DEPT_CONFIG_HEADERS'],
});

test('insQueueWaitVerdict_: 1.5x the median of the 3 prior whole months, at 5+ calls a day', function () {
  const months = [
    { month: '2026-05', avgAnswerSec: 99 },   // outside the 3 prior months
    { month: '2026-06', avgAnswerSec: 20 },
    { month: '2026-07', avgAnswerSec: 30 },
    { month: '2026-08', avgAnswerSec: 25 },
    { month: '2026-09', avgAnswerSec: 60 },   // the window's own month
  ];
  const days = [{ totalCalls: 30 }, { totalCalls: 30 }, { totalCalls: 0 }];
  let v = h.call('insQueueWaitVerdict_', { avgAnswerSec: 38, totalCalls: 60 }, months, days, '2026-09-01');
  assert.equal(v.ownMedianSec, 25);
  assert.equal(v.ratio, 1.52);
  assert.equal(v.callsPerDay, 30, 'calls per ACTIVE day');
  assert.equal(v.flagged, true);
  v = h.call('insQueueWaitVerdict_', { avgAnswerSec: 37, totalCalls: 60 }, months, days, '2026-09-01');
  assert.equal(v.flagged, false, '1.48x is under the line');
  v = h.call('insQueueWaitVerdict_', { avgAnswerSec: 60, totalCalls: 8 }, months, [{ totalCalls: 4 }, { totalCalls: 4 }], '2026-09-01');
  assert.equal(v.eligible, false);
  assert.equal(v.flagged, false, 'a queue under 5 calls a day is never flagged');
  v = h.call('insQueueWaitVerdict_', { avgAnswerSec: 60, totalCalls: 60 }, months.slice(2), days, '2026-09-01');
  assert.equal(v.insufficient, true, 'fewer than 3 prior months');
  v = h.call('insQueueWaitVerdict_', { avgAnswerSec: 60, totalCalls: 60 },
    [{ month: '2026-06', avgAnswerSec: 20 }, { month: '2026-07', avgAnswerSec: 0 }, { month: '2026-08', avgAnswerSec: 25 }], days, '2026-09-01');
  assert.equal(v.insufficient, true, 'a prior month with no answered calls cannot anchor the median');
});

test('queue health carries each queue\'s wait verdict from the real QCD monthly buckets', function () {
  const QCD_HEADER = ['Month Year', 'Week', 'Date', 'Call Queue', 'Call Source', 'Total Calls',
    'Total Answered', 'Abandoned', 'Longest Wait', 'Avg Answer', 'Abandoned %', 'Violations'];
  const row = function (iso, q, total, avg, src) {
    return ['', '', iso, q, src || 'Total Calls', total, total - 2, 2, '0:02:00', avg, '', 0];
  };
  const rows = [];
  ['2026-06', '2026-07', '2026-08'].forEach(function (m) {
    rows.push(row(m + '-10', 'A_Q_Big', 100, '0:00:20'));
    rows.push(row(m + '-10', 'A_Q_Tiny', 3, '0:00:20'));
  });
  ['01', '02', '03'].forEach(function (d) {
    rows.push(row('2026-09-' + d, 'A_Q_Big', 100, '0:00:40'));
    rows.push(row('2026-09-' + d, 'A_Q_Big', 50, '0:09:00', 'CSR'));   // a sub-source: never counted
    rows.push(row('2026-09-' + d, 'A_Q_Tiny', 3, '0:00:40'));
  });
  h.state.userEmail = 'admin@x.com';
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'DO NOT EDIT!': rosterGrid({ Alpha: ['Anna, 201'] }),
    'Dept Config': [h.consts.DEPT_CONFIG_HEADERS].concat([['Alpha', 'A_Q_Big, A_Q_Tiny', '', '', '', 'TRUE', '', '', '', '']]),
    'QCD Historical Data': [QCD_HEADER].concat(rows),
  } });
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  h.ctx.QCD_SHEET_DATA_MEMO_ = null;
  h.state.cache.clear();

  const rep = h.call('computeQcdReport_', 'Alpha', '2026-09-01', '2026-09-03', true, true);
  const aug = rep.trendData.perQueue.A_Q_Big.monthly.filter(function (b) { return b.month === '2026-08'; })[0];
  assert.equal(aug.avgAnswerSec, 20, 'the monthly bucket carries its answered-weighted avg answer');

  const qh = h.call('insightsQueueHealth_', 'Alpha', '2026-09-01', '2026-09-03', '2026-08-29', '2026-08-31');
  const by = {};
  qh.perQueue.forEach(function (q) { by[q.queue] = q.wait; });
  assert.equal(by.A_Q_Big.ownMedianSec, 20);
  assert.equal(by.A_Q_Big.ratio, 2);
  assert.equal(by.A_Q_Big.flagged, true, '100 calls a day at twice its own norm');
  assert.equal(by.A_Q_Tiny.ratio, 2);
  assert.equal(by.A_Q_Tiny.flagged, false, '3 calls a day is too few to judge');
});

// Broad-scan 2026-10-14, Batch 5 (F20-F24, F28): the brief's honesty fixes.
const cbFor = extractFn(F, 'insBriefCallbackFor_');
const lookCount = extractFn(F, 'insBriefLookCount_');
const queueVisible = extractFn(F, 'insBriefQueueVisible_');
function srcOf(file) { return fs.readFileSync(path.join(DIR, file), 'utf8'); }
function bodyOf(file, name) {
  const text = srcOf(file);
  const start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' is missing from ' + file);
  const open = text.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return text.slice(start);
}

test('F20: the brief quotes callbacks ONLY for the window on screen', function () {
  const store = { key: 'CSR|2026-10-01|2026-10-10', data: { callback: { rate: 0.5 } } };
  assert.deepEqual(cbFor(store, 'CSR|2026-10-01|2026-10-10'), { rate: 0.5 });
  assert.equal(cbFor(store, 'Sales|2026-10-01|2026-10-10'), null, 'another dept\'s payload is never quoted');
  assert.equal(cbFor(store, 'CSR|2026-10-02|2026-10-10'), null, 'nor another window\'s');
  assert.equal(cbFor(store, null), null, 'no current window -> nothing');
  assert.equal(cbFor({ key: 'k', data: null }, 'k'), null);
  const brief = bodyOf(F, 'insRenderBrief_');
  assert.match(brief, /insBriefCallbackFor_\(INS_CB_, cbw \? \[cbw\.department, cbw\.from, cbw\.to\]\.join\('\|'\) \+ excPageKey_\(\) : null\)/,
    'the key is built exactly as insCbSync_ builds INS_CB_.key');
  assert.match(bodyOf(F, 'insCbSync_'), /var key = \[w\.department, w\.from, w\.to\]\.join\('\|'\) \+ excPageKey_\(\);/);
  // Step 3: the row is updated IN PLACE -- a rebuild would move the sections
  // and take the focus off a row the user just opened.
  assert.match(bodyOf(F, 'insCbRender_'), /insBriefRowFromHead_\('callbacks'\)/, 'a callbacks load updates its brief row');
  assert.doesNotMatch(bodyOf(F, 'insCbRender_'), /insRenderBrief_\(/, 'and never rebuilds the accordion');
});

test('F23: the "need a look" count includes the top line\'s own tier', function () {
  assert.equal(lookCount([{ tier: 'green' }, { tier: 'grey' }], 'red'), 1, 'a red pill is never "Nothing needs a look"');
  assert.equal(lookCount([{ tier: 'amber' }], 'amber'), 2);
  assert.equal(lookCount([{ tier: 'red' }, { tier: 'green' }], 'green'), 1);
  assert.equal(lookCount([], 'grey'), 0);
  assert.match(bodyOf(F, 'insRenderBrief_'), /var look = insBriefLookCount_\(ranked, hasCalls \? topTier : 'grey'\);/);
});

test('F28: no Queue health row while the Queue health fold is hidden', function () {
  assert.equal(queueVisible(null), false);
  assert.equal(queueVisible({}), false, 'a payload with no totals, error or unmapped flag hides the fold');
  assert.equal(queueVisible({ totals: {} }), true);
  assert.equal(queueVisible({ error: 'x' }), true);
  assert.equal(queueVisible({ unmapped: true }), true);
  const brief = bodyOf(F, 'insRenderBrief_');
  assert.match(brief, /if \(insBriefQueueVisible_\(data\.queueHealth\)\) \{[\s\S]{0,80}rows\.unshift\(Object\.assign\(\{ key: 'queue' \}/);
  assert.doesNotMatch(brief, /var rows = \[\s*Object\.assign\(\{ key: 'queue' \}/, 'the queue row is never unconditional again');
  // The rule mirrors the render's own hide test: error and unmapped show a
  // note, otherwise no totals hides the fold.
  assert.match(bodyOf(F, 'insRenderQueueHealth_'), /if \(!qh \|\| !qh\.totals\) \{ wrap\.style\.display = 'none'; insQhFoldSync_\(''\); return; \}/);
});

test('F24 / Step 3: the Callbacks deep link opens the brief row and never touches the outbound columns', function () {
  const deep = bodyOf(F, 'insCbDeepLink_');
  assert.doesNotMatch(deep, /obDir_\s*=/, 'the link no longer flips the direction');
  assert.match(deep, /if \(insBriefMounted_\(fold\)\) \{ insBriefToggle_\('callbacks', true\); return; \}/,
    'a mounted section opens through its row');
  assert.match(deep, /INS_BRIEF_OPEN_\.callbacks = true;/, 'before the brief exists, its first build opens the row');
  assert.ok(!/function insBriefGo_\(/.test(srcOf(F)), 'the old jump-and-scroll is gone');
});
test('F22: the headline\'s "behind" count uses the R18 benchmark the chips use', function () {
  const head = bodyOf('script-4-nav.html', 'insHeadline_');
  assert.match(head, /const teamPctH = insTeamBenchmarkPct_\(data\);/);
  assert.doesNotMatch(head, /const teamPctH = Number\(\(t\.pct \|\| \{\}\)\.val\)/);
});

test('F21: entering or leaving View-as redraws the Insights trend (its shading is admin-only)', function () {
  assert.match(bodyOf('script-3-overview.html', 'applyViewAs_'),
    /if \(typeof insLastData !== 'undefined' && insLastData && typeof insDrawTrendChart_ === 'function'\) \{\s*try \{ insDrawTrendChart_\(insLastData\); \}/);
});

// G2 (broad-scan 259, E1): the brief labels a top line judged against the
// company DEFAULT answer target, and the Alerts -> Answer targets editor lists
// which depts ride that default -- under 80/10 a red pill is the default's
// verdict, not one an admin chose for the dept.
test('G2: answerStdFor_ marks a dept with no own target as isDefault; the brief labels it', function () {
  const nav = fs.readFileSync(path.join(DIR, 'script-4-nav.html'), 'utf8');
  const src = function (name) {
    const start = nav.indexOf('function ' + name + '(');
    const open = nav.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < nav.length; i++) {
      if (nav[i] === '{') depth++;
      else if (nav[i] === '}' && --depth === 0) return nav.slice(start, i + 1);
    }
    return '';
  };
  const win = { __ANSWER_TARGETS__: { global: 80 }, __STANDARDS__: { answer: { band: 10, depts: { CSR: { target: 92, band: 2 } } } } };
  // eslint-disable-next-line no-new-func
  const stdFor = new Function('window', src('answerTarget_') + '\n' + src('answerStdFor_') + '\nreturn answerStdFor_;')(win);
  assert.deepEqual(stdFor('CSR'), { target: 92, band: 2, isDefault: false });
  assert.deepEqual(stdFor('Sales'), { target: 80, band: 10, isDefault: true });
  assert.equal(stdFor(null).isDefault, true);

  const note = extractFn(F, 'insBriefTargetNote_');
  assert.equal(note(stdFor('Sales'), true), 'Default 80% target');
  assert.equal(note(stdFor('CSR'), true), '', 'a dept with its own target gets no label');
  assert.equal(note(stdFor('Sales'), false), '', 'no calls, no tier to qualify');
  const brief = fs.readFileSync(path.join(DIR, F), 'utf8');
  assert.match(brief, /insBriefTargetNote_\(answerStdFor_\(dept\), hasCalls\)/, 'the top line asks the same standard its tier used');
});

test('G2: the Answer targets editor splits the depts into own-target and company-default', function () {
  const cov = extractFn('script-7-admin.html', 'alAnswerTargetCoverage_');
  const c = cov(['CSR', 'Sales', 'PAP', 'Power'], { CSR: { target: 92, band: 2 }, Power: { target: 85 }, Ghost: { target: 70 } });
  assert.deepEqual(c.own, ['CSR 92% (amber 2)', 'Power 85%']);
  assert.deepEqual(c.defaults, ['Sales', 'PAP'], 'an override for a dept not on the roster is not counted');
  assert.deepEqual(cov([], null), { own: [], defaults: [] });
  const admin = fs.readFileSync(path.join(DIR, 'script-7-admin.html'), 'utf8');
  assert.match(admin, /alRenderAnswerTargets_\(data && data\.answerTargets, data && data\.departments\)/,
    'the init render hands the editor the roster dept list');
});

test('G3: the Access modal\'s pending-welcome bar wording follows the flag', function () {
  const txt = extractFn('script-7-admin.html', 'acPendingWelcomeText_');
  assert.equal(txt(0, true), '');
  assert.match(txt(1, false), /^1 staged agent has no welcome email yet\. Once agent sign-in is on/);
  assert.match(txt(3, true), /^3 staged agents have not been sent a welcome email yet\. Agent sign-in is on/);
});

// E5 / ST4 (broad-scan 259): the brief's Callbacks row exists only while the
// Outbound view is available, which View-as decides. Entering a preview
// re-renders the brief WITHOUT the row; leaving it on the same dept and window
// re-rendered nothing, so the admin's brief stayed without it (found by
// tools/ui-harness/drive-crossstate.js). applyViewAs_ now re-renders the brief
// from the held payload, after the data-view-as attribute is set -- the order
// matters, since obAllowed_ reads the switch's computed display.
test('E5: applyViewAs_ re-renders the brief from the held payload, after the view-as attribute changes', function () {
  const src = fs.readFileSync(path.join(DIR, 'script-3-overview.html'), 'utf8');
  const start = src.indexOf('function applyViewAs_(');
  const body = src.slice(start, src.indexOf('\n  }\n', start));
  const attr = body.lastIndexOf("document.body.removeAttribute('data-view-as')");
  const render = body.indexOf('insRenderBrief_(insLastData)');
  assert.ok(render !== -1, 'applyViewAs_ no longer re-renders the brief');
  assert.ok(attr !== -1 && render > attr, 'the brief must re-render AFTER the view-as attribute is set or removed');
});
