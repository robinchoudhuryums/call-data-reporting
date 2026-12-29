'use strict';

// ST1 (cycle 262, E2a): SAME DAY, ANY WINDOW. A department's figure for one day
// is one number: read alone, inside a week, inside a month's trend, on every
// surface. F2 (QSV-1) broke exactly that -- a one-day view showed a sub-queue
// 55 calls where any longer view showed 0 -- and no per-reader suite could see
// it, because each asks one window.
//
// One fixture, shaped like the RingCentral cutover: seven workdays, the queues
// RENAMED and the call ids changing format half way through, a crossover agent,
// days a sub-queue is silent, an all-department exception day and a
// one-department one. The expected figures come from the FIXTURE (TRUTH below),
// never from a reader, so two readers wrong the same way still fail. Every
// reader runs over every window [i..j], from the sheet and through the Neon
// branch.
//
// COMPLETENESS (the last test): every dashboard function that reads DQE rows is
// in READERS -- driven here, or exempt with a reason. A new DQE reader fails CI
// until it is placed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { dqeRow, dqeSheet, rosterGrid } = require('../harness/fixtures');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const J = function (x) { return JSON.parse(JSON.stringify(x)); };
const PROC_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
// The Overview's weekday axis assumes process TZ == script TZ (tests/README.md).
const OV_SKIP = PROC_TZ !== 'America/Chicago' ? 'the Overview axis needs TZ=America/Chicago' : false;

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'CompanyOverview.gs', 'QCDReport.gs', 'DeptConfig.gs', 'Data.gs',
          'NeonRead.gs', 'InboundReport.gs', 'OutboundReport.gs', 'ExceptionDays.gs', 'PartialDays.gs',
          'MissedCallsReport.gs', 'IndividualReport.gs', 'InsightsReport.gs', 'Alerts.gs', 'Digest.gs',
          'AgentHome.gs', 'AgentDay.gs', 'DayQuickView.gs'],
  capture: ['SHEETS', 'DEPT_CONFIG_HEADERS', 'EXCEPTION_DAYS_HEADERS'],
});

// ── the fixture ─────────────────────────────────────────────────────────────
const DAYS = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14', '2026-12-15'];
const CUTOVER = '2026-12-10';              // new queue names and new call ids from here on
const ALL_OUT = '2026-12-09';              // exception day, every department
const SALES_OUT = '2026-12-14';            // exception day, Sales only
const DEPTS = ['CSR', 'Spanish', 'Sales'];
const ROSTERS = { CSR: ['Anna', 'Bob'], Spanish: ['Anna', 'Iris'], Sales: ['Sam'] };
const NAME = { CSR: ['A_Q_CSR', 'A_Q_Main_RC'], Spanish: ['A_Q_Spanish', 'A_Q_Spanish_RC'], Sales: ['A_Q_Sales', 'A_Q_Sales_RC'] };
const queueOn = function (dept, day) { return NAME[dept][day < CUTOVER ? 0 : 1]; };
// A long 8x8 number, and the RingCentral text shape -- one of them carries
// "4e4z" (the RC-ID trap: read as a number it is "lost").
const callId = function (day, n) {
  return day < CUTOVER ? '17' + day.replace(/-/g, '').slice(2) + '0000' + n
    : 's-a7860201b44e4z1a' + day.slice(-2) + '4e4z' + n;
};

// CALLS[day][agent][dept] = [rung, missed]. Spanish is silent on 12-08 and
// 12-14 while Anna, on both rosters, works the CSR queue.
const CALLS = {
  '2026-12-07': { Anna: { CSR: [8, 1], Spanish: [4, 1] }, Bob: { CSR: [6, 2] }, Iris: { Spanish: [5, 0] }, Sam: { Sales: [9, 1] } },
  '2026-12-08': { Anna: { CSR: [55, 3] }, Bob: { CSR: [7, 1] }, Sam: { Sales: [4, 0] } },
  '2026-12-09': { Anna: { CSR: [40, 38], Spanish: [30, 30] }, Bob: { CSR: [20, 19] }, Sam: { Sales: [25, 25] } },
  '2026-12-10': { Anna: { CSR: [10, 2], Spanish: [3, 1] }, Bob: { CSR: [11, 0] }, Iris: { Spanish: [6, 2] }, Sam: { Sales: [8, 2] } },
  '2026-12-11': { Anna: { CSR: [12, 1], Spanish: [2, 0] }, Bob: { CSR: [9, 3] }, Iris: { Spanish: [7, 1] }, Sam: { Sales: [5, 1] } },
  '2026-12-14': { Anna: { CSR: [31, 2] }, Bob: { CSR: [5, 1] }, Sam: { Sales: [19, 18] } },
  '2026-12-15': { Anna: { CSR: [9, 1], Spanish: [6, 1] }, Bob: { CSR: [4, 0] }, Iris: { Spanish: [3, 1] }, Sam: { Sales: [6, 1] } },
};
const EXT = { Anna: '103,104', Bob: '103', Iris: '104', Sam: '201' };

const hms = function (s) {
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  return p(Math.floor(s / 3600)) + ':' + p(Math.floor((s % 3600) / 60)) + ':' + p(s % 60);
};
/** The missed-ring times of one agent-day-queue: one per missed ring, distinct across queues. */
function missedTimes(dept, missed) {
  const out = [];
  for (let i = 0; i < missed; i++) out.push(hms(10 * 3600 + 600 * i + 7 * DEPTS.indexOf(dept)));
  return out;
}
function agentRow(day, agent) {
  const per = CALLS[day][agent];
  const split = {}, times = [];
  let rung = 0, missed = 0;
  Object.keys(per).forEach(function (dept) {
    const r = per[dept][0], m = per[dept][1], mt = missedTimes(dept, m);
    rung += r; missed += m; times.push.apply(times, mt);
    split[queueOn(dept, day)] = { u: r, r: r, m: m, a: r - m, t: 60 * (r - m), n: r - m, mt: mt.join(',') };
  });
  const slots = [];
  for (let i = 0; i < 19; i++) slots.push([]);
  times.sort().forEach(function (t) {
    const sec = Number(t.slice(0, 2)) * 3600 + Number(t.slice(3, 5)) * 60;
    slots[Math.floor((sec - 8 * 3600) / 1800)].push(t);
  });
  const o = { date: day, agent: agent, ext: EXT[agent], unique: rung, rung: rung, missed: missed, answered: rung - missed,
    ttt: hms(60 * (rung - missed)), att: rung > missed ? '0:01:00' : '0:00:00', slots: slots.map(function (x) { return x.join(','); }) };
  // Bob's first missed ring each day was on a call the caller gave up on.
  if (agent === 'Bob' && missed) { o.abdIds = callId(day, 1); o.abdTimes = missedTimes('CSR', 1)[0]; }
  const r = dqeRow(o);
  r.vals[34] = r.disp[34] = JSON.stringify(split);
  return r;
}
/** INV-23: two calls abandoned in CSR's queue with nobody rung, under the queue's name THAT day. */
function sentinelRow(day) {
  return dqeRow({ date: day, agent: queueOn('CSR', day), ext: '103', abdIds: callId(day, 2) + ',' + callId(day, 3), abdTimes: '11:00:00,11:05:00',
    slots: ['', '', '', '', '', '', '11:00:00,11:05:00'] });
}
function dqeGrid() {
  const rows = [];
  DAYS.forEach(function (day) {
    Object.keys(CALLS[day]).forEach(function (agent) { rows.push(agentRow(day, agent)); });
    rows.push(sentinelRow(day));
  });
  return dqeSheet(rows);
}

const ALIASES = { CSR: 'A_Q_CSR, A_Q_Main_RC', Spanish: 'A_Q_Spanish_RC', Sales: 'A_Q_Sales_RC' };
function install(opts) {
  opts = opts || {};
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com', QUEUE_SPLIT_SCOPE: 'dept' };
  if (opts.source === 'neon') h.state.props.DQE_READ_SOURCE = 'neon';
  h.state.userEmail = 'admin@x.com';
  const H = J(h.consts.DEPT_CONFIG_HEADERS), aliases = opts.aliases || ALIASES;
  const cfg = Object.keys(aliases).map(function (d) {
    const r = H.map(function () { return ''; });
    r[0] = d; r[H.indexOf('Active')] = 'TRUE'; r[H.indexOf('Inbound Queue Aliases')] = aliases[d];
    return r;
  });
  const sheets = {
    'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 103', 'Bob, 103'], Spanish: ['Anna, 104', 'Iris, 104'], Sales: ['Sam, 201'] }),
    'DQE Historical Data': dqeGrid(),
  };
  sheets[h.consts.SHEETS.DEPT_CONFIG] = [H].concat(cfg);
  sheets[h.consts.SHEETS.EXCEPTION_DAYS] = [J(h.consts.EXCEPTION_DAYS_HEADERS),
    [ALL_OUT, '', 'phones down', 'TRUE', 'admin@x.com', ''], [SALES_OUT, 'Sales', 'Sales queue down', 'TRUE', 'admin@x.com', '']];
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  h.state.cache.clear();
}
// The Neon branch: the same rows, filtered to the agents a reader asked for,
// as the real query does. (That the two sources hold the same rows is
// compareDqeDalSources' job, not this suite's.)
h.ctx.neonFetchDqeRows_ = function (from, to, o) {
  const rows = h.ctx.sheetFetchDqeRows_(from, to, o);
  const want = o && o.agents ? Array.from(o.agents) : null;
  return want ? rows.filter(function (r) { return want.indexOf(r.agent) !== -1; }) : rows;
};
h.ctx.getDashboardNeonConn_ = function () { return null; };

const outFor = function (dept, day) { return day === ALL_OUT || (dept === 'Sales' && day === SALES_OUT); };
/** What `dept` really did on `day` (optionally one agent), as [answered, missed]. */
function truth(dept, day, agent) {
  if (outFor(dept, day)) return [0, 0];
  let a = 0, m = 0;
  ROSTERS[dept].forEach(function (n) {
    if (agent && n !== agent) return;
    const c = (CALLS[day][n] || {})[dept];
    if (c) { a += c[0] - c[1]; m += c[1]; }
  });
  return [a, m];
}
const add = function (x, y) { return [x[0] + y[0], x[1] + y[1]]; };
const between = function (i, j) { return DAYS.slice(i, j + 1); };
const truthOver = function (dept, days, agent) { return days.reduce(function (t, d) { return add(t, truth(dept, d, agent)); }, [0, 0]); };
const pct = function (t) { return (t[0] + t[1]) ? Math.round(t[0] / (t[0] + t[1]) * 1000) / 10 : null; };

/** Runs fn(from, to, days, label) for every window, on both sources. */
function everyWindow(fn) {
  ['sheet', 'neon'].forEach(function (source) {
    install({ source: source });
    for (let i = 0; i < DAYS.length; i++) {
      for (let j = i; j < DAYS.length; j++) fn(DAYS[i], DAYS[j], between(i, j), source + ' ' + DAYS[i] + '..' + DAYS[j]);
    }
  });
}
const call = function () { return J(h.call.apply(h, arguments)); };

test('the fixture is what it says: renamed queues, new ids, quiet and exception days', function () {
  assert.equal(queueOn('CSR', '2026-12-08'), 'A_Q_CSR');
  assert.equal(queueOn('CSR', '2026-12-10'), 'A_Q_Main_RC');
  assert.match(callId('2026-12-08', 1), /^\d+$/);
  assert.match(callId('2026-12-10', 1), /^s-a.*4e4/);
  assert.deepEqual(truth('Spanish', '2026-12-08'), [0, 0], 'a quiet day');
  assert.deepEqual(truth('CSR', ALL_OUT), [0, 0]);
  assert.notDeepEqual(truth('CSR', SALES_OUT), [0, 0]);
  assert.deepEqual(truth('Spanish', '2026-12-07'), [8, 1]);
});

// ── the readers ─────────────────────────────────────────────────────────────

test('My Department: totals, agent rows and day bars', function () {
  everyWindow(function (from, to, days, label) {
    DEPTS.forEach(function (dept) {
      const s = call('getDepartmentSummary', { department: dept, from: from, to: to, subScope: 'own' });
      assert.deepEqual([s.totals.totalAnswered, s.totals.totalMissed], truthOver(dept, days), dept + ' totals ' + label);
      ROSTERS[dept].forEach(function (agent) {
        const row = s.rows.filter(function (r) { return r.agent === agent; })[0];
        assert.deepEqual(row ? [row.totalAnswered, row.totalMissed] : [0, 0], truthOver(dept, days, agent), dept + '/' + agent + ' ' + label);
      });
      const byDay = {};
      (s.totals.daily || []).forEach(function (d) { byDay[d[0]] = [d[1], d[2]]; });
      days.forEach(function (d) { assert.deepEqual(byDay[d] || [0, 0], truth(dept, d), dept + ' day bar ' + d + ' in ' + label); });
    });
  });
});

test('My Department, combined view: a crossover agent\'s day splits between the two groups', function () {
  everyWindow(function (from, to, days, label) {
    const s = call('getDepartmentSummary', { department: 'CSR', from: from, to: to });
    const both = add(truthOver('CSR', days), truthOver('Spanish', days));
    assert.deepEqual([s.totals.totalAnswered, s.totals.totalMissed], both, 'combined total ' + label);
    s.deptGroups.forEach(function (g) {
      assert.deepEqual([g.totals.totalAnswered, g.totals.totalMissed], truthOver(g.dept, days), g.dept + ' group ' + label);
    });
  });
});

test('Missed calls: each ring, each abandoned call and its id, across the id format change', function () {
  everyWindow(function (from, to, days, label) {
    DEPTS.forEach(function (dept) {
      const r = call('getMissedCallsReport', { department: dept, from: from, to: to });
      const got = [];
      r.agents.forEach(function (a) { a.missedTimes.forEach(function (t) { got.push([a.name, t.date, t.time, t.abandoned, t.parentId].join('|')); }); });
      const want = [];
      let calls = 0;
      days.forEach(function (d) {
        if (outFor(dept, d)) return;
        ROSTERS[dept].forEach(function (agent) {
          const c = (CALLS[d][agent] || {})[dept];
          missedTimes(dept, c ? c[1] : 0).forEach(function (t, i) {
            const abd = agent === 'Bob' && i === 0;
            if (abd) calls++;
            want.push([agent, d, t, abd, abd ? callId(d, 1) : null].join('|'));
          });
        });
        if (dept === 'CSR') calls += 2;      // the two nobody-rang calls
      });
      assert.deepEqual(got.sort(), want.sort(), dept + ' ' + label);
      assert.equal(r.meta.abandonedCallCount, calls, dept + ' abandoned calls ' + label);
      assert.equal(r.meta.abandonedDetailLost, false, 'no id read as a damaged number: ' + label);
    });
  });
});

test('Individual Report: an agent\'s figures, and the trend month beside them', function () {
  everyWindow(function (from, to, days, label) {
    DEPTS.forEach(function (dept) {
      const r = call('getIndividualReport', { department: dept, agents: ROSTERS[dept], from: from, to: to });
      ROSTERS[dept].forEach(function (agent) {
        const card = r.summaryData.filter(function (c) { return c.name === agent; })[0];
        assert.deepEqual(card ? [card.raw.answered, card.raw.missed] : [0, 0], truthOver(dept, days, agent), dept + '/' + agent + ' ' + label);
        const month = (r.trendData.datasets[agent] || []).slice(-1)[0];
        if (month) {   // the trend runs from its first month to `to`, whatever `from` is
          assert.deepEqual([month.answered, month.missed], truthOver(dept, between(0, DAYS.indexOf(to)), agent), dept + '/' + agent + ' December, ' + label);
        }
      });
    });
  });
});

test('Insights: the team, each agent, and both day series', function () {
  everyWindow(function (from, to, days, label) {
    DEPTS.forEach(function (dept) {
      const r = call('getInsightsReport', { department: dept, agents: [], from: from, to: to });
      assert.deepEqual([r.teamStats.answered.val, r.teamStats.missed.val], truthOver(dept, days), dept + ' ' + label);
      r.agentData.forEach(function (a) {
        assert.deepEqual([a.metrics.answered.val, a.metrics.missed.val], truthOver(dept, days, a.name), dept + '/' + a.name + ' ' + label);
      });
      ['trendDaily', 'trendYtd'].forEach(function (k) {
        const t = r[k];
        assert.ok(t && t.labels && t.series, k + ' is there: ' + label);
        (k === 'trendDaily' ? days : between(0, DAYS.indexOf(to))).forEach(function (d) {
          const at = t.labels.findIndex(function (l) { return String(l).slice(-5) === d.slice(-5); });
          assert.deepEqual(at === -1 ? [0, 0] : [t.series[at].answered, t.series[at].missed], truth(dept, d), dept + ' ' + k + ' ' + d + ' in ' + label);
        });
      });
    });
  });
});

test('Agent app: the KPIs, the day trend, and the month in the history', function () {
  everyWindow(function (from, to, days, label) {
    [['CSR', 'Anna'], ['Spanish', 'Anna'], ['CSR', 'Bob'], ['Sales', 'Sam']].forEach(function (who) {
      const r = call('getAgentHome', { department: who[0], agentName: who[1], from: from, to: to });
      assert.deepEqual([r.me.answered, r.me.missed], truthOver(who[0], days, who[1]), who.join('/') + ' ' + label);
      assert.deepEqual([r.team.answered, r.team.missed], truthOver(who[0], days), who[0] + ' team ' + label);
      const byDay = {};
      r.trend.forEach(function (d) { byDay[d.date] = [d.answered, d.missed]; });
      between(0, DAYS.indexOf(to)).forEach(function (d) {
        assert.deepEqual(byDay[d] || [0, 0], truth(who[0], d, who[1]), who.join('/') + ' trend ' + d + ' in ' + label);
      });
      assert.equal(r.missedTotal, truthOver(who[0], days, who[1])[1], who.join('/') + ' missed list ' + label);
    });
  });
  ['sheet', 'neon'].forEach(function (source) {
    install({ source: source });
    [['CSR', 'Anna'], ['Spanish', 'Anna'], ['Sales', 'Sam']].forEach(function (who) {
      const m = call('getAgentHistory', { department: who[0], agentName: who[1] }).months.slice(-1)[0];
      assert.equal(m.month, '2026-12');
      assert.deepEqual([m.me.answered, m.me.missed], truthOver(who[0], DAYS, who[1]), who.join('/') + ' December, ' + source);
    });
  });
});

test('Agent day strip, agent panel and day quick view: one day, whatever the strip spans', function () {
  everyWindow(function (from, to, days, label) {
    [['CSR', 'Anna'], ['Spanish', 'Anna'], ['Sales', 'Sam']].forEach(function (who) {
      const r = call('getAgentDayStrip', { department: who[0], agentName: who[1], from: from, to: to });
      const byDay = {};
      r.days.forEach(function (d) { byDay[d.date] = d; });
      days.forEach(function (d) {
        const got = byDay[d];
        if (outFor(who[0], d)) {
          // The strip lists a day the reports leave out, marked (EXC-2).
          if (got) assert.ok(got.exceptionDay, who.join('/') + ' ' + d + ' is marked: ' + label);
          return;
        }
        assert.deepEqual(got ? [got.answered, got.missed] : [0, 0], truth(who[0], d, who[1]), who.join('/') + ' ' + d + ' in ' + label);
      });
    });
  });
  ['sheet', 'neon'].forEach(function (source) {
    install({ source: source });
    [['CSR', 'Anna'], ['Spanish', 'Anna'], ['Sales', 'Sam']].forEach(function (who) {
      DAYS.forEach(function (d) {
        const day = call('getAgentDay', { department: who[0], agentName: who[1], date: d });
        if (outFor(who[0], d)) { assert.ok(day.meta.exceptionDay, 'the agent panel marks ' + d); return; }
        assert.deepEqual(day.day ? [day.day.answered, day.day.missed] : [0, 0], truth(who[0], d, who[1]), who.join('/') + ' panel ' + d + ', ' + source);
      });
    });
    DEPTS.forEach(function (dept) {
      const v = call('getDayQuickView', { department: dept, dates: DAYS.slice(-2) }).days;
      DAYS.slice(-2).forEach(function (d) {
        assert.deepEqual(v[d].errors, {});
        const g = (v[d].summary.deptGroups || []).filter(function (x) { return x.dept === dept; })[0] || v[d].summary;
        assert.deepEqual([g.totals.totalAnswered, g.totals.totalMissed], truth(dept, d), dept + ' quick view ' + d + ', ' + source);
      });
    });
  });
});

test('Alerts: a day read alone equals the day out of a window read', function () {
  ['sheet', 'neon'].forEach(function (source) {
    install({ source: source });
    DEPTS.forEach(function (dept) {
      const roster = h.call('getRosterForDepartment_', dept);
      DAYS.forEach(function (d) {
        const alone = call('computeDeptAnswerRateForDate_', dept, d, roster);
        const inside = h.inExecution(function () {
          h.call('alertRowsForRange_', DAYS[0], DAYS[DAYS.length - 1]);
          return call('computeDeptAnswerRateForDate_', dept, d, roster);
        });
        assert.deepEqual([alone.answered, alone.missed], truth(dept, d), dept + ' ' + d + ' alone, ' + source);
        assert.deepEqual(inside, alone, dept + ' ' + d + ' inside the window read, ' + source);
      });
    });
  });
});

test('Digest: the email figures, and the week-over-week pair', function () {
  everyWindow(function (from, to, days, label) {
    DEPTS.forEach(function (dept) {
      const t = call('computeDigestStats_', dept, from, to).totals;
      assert.deepEqual([t.totalAnswered, t.totalMissed], truthOver(dept, days), dept + ' ' + label);
    });
  });
  // The narrative needs a current and a prior week: 12-14/15 against 12-07..11.
  ['sheet', 'neon'].forEach(function (source) {
    install({ source: source });
    const wow = call('computeDigestWowDriver_', 'CSR', '2026-12-15');
    assert.ok(wow, 'the fixture is busy enough for a week-over-week line');
    const week = function (a, b) { return truthOver('CSR', DAYS.filter(function (d) { return d >= a && d <= b; })); };
    assert.equal(wow.curPct, pct(week('2026-12-09', '2026-12-15')), source);
    assert.equal(wow.prevPct, pct(week('2026-12-02', '2026-12-08')), source);
  });
});

test('Agent picker: a window\'s active agents are the days\' active agents together', function () {
  everyWindow(function (from, to, days, label) {
    DEPTS.forEach(function (dept) {
      const got = call('computeActiveAgentsInRange_', dept, from, to, h.call('getRosterForDepartment_', dept)).agents.sort();
      const want = ROSTERS[dept].filter(function (n) { const t = truthOver(dept, days, n); return t[0] + t[1] > 0; }).sort();
      assert.deepEqual(got, want, dept + ' ' + label);
    });
  });
});

test('Overview: the 30-day line, the 90-day line, the year line and the tile agree on every day', { skip: OV_SKIP }, function () {
  ['sheet', 'neon'].forEach(function (source) {
    install({ source: source });
    const ov = call('getCompanyOverview', {}), ytd = call('getOverviewChartTrend', {});
    const last = DAYS[DAYS.length - 1];
    assert.equal(ov.latestDate, last);
    const ytdTrend = function (name) {
      const d = (ytd.depts || []).filter(function (x) { return x.name === name; })[0];
      assert.ok(d, 'the year chart has ' + name);
      return d.trend || d.trendChart;
    };
    DEPTS.forEach(function (dept) {
      const tile = ov.depts.filter(function (d) { return d.name === dept; })[0];
      assert.deepEqual([tile.latest.answered, tile.latest.missed], truth(dept, last), dept + ' tile, ' + source);
      DAYS.forEach(function (d) {
        const want = pct(truth(dept, d));
        const at = function (labels, series) { const i = labels.indexOf(d); return i === -1 ? null : series[i]; };
        assert.equal(at(ov.trendIsoLabels, tile.trend), want, dept + ' 30-day ' + d + ', ' + source);
        assert.equal(at(ov.chartTrendIsoLabels, tile.trendChart), want, dept + ' 90-day ' + d + ', ' + source);
        assert.equal(at(ytd.trendIsoLabels, ytdTrend(dept)), want, dept + ' year ' + d + ', ' + source);
      });
    });
  });
});

// ── the one exception, and it has to say so ─────────────────────────────────

test('a renamed queue nobody has MAPPED breaks the rule, and both views name it', function () {
  // B-1 by design: with the new name on no department, the first new day alone
  // falls open to the agent's all-queue figures, and a longer window (where the
  // old name still matches) counts none of that day. Mapping the new name BEFORE
  // the first import under it is the cutover step; this pins that each view
  // reports the fault until then.
  install({ aliases: { CSR: 'A_Q_CSR', Spanish: 'A_Q_Spanish_RC', Sales: 'A_Q_Sales_RC' } });
  const day = call('getDepartmentSummary', { department: 'CSR', from: CUTOVER, to: CUTOVER, subScope: 'own' });
  assert.equal(day.meta.queueSplitFellOpen, true);
  assert.equal(day.totals.totalRung, 24, 'Anna 10 + 3 Spanish, Bob 11: all queues, flagged');
  const week = call('getDepartmentSummary', { department: 'CSR', from: DAYS[0], to: CUTOVER, subScope: 'own' });
  assert.equal(week.meta.queueSplitFellOpen, false);
  assert.deepEqual(week.totals.daily.filter(function (d) { return d[0] === CUTOVER; }).map(function (d) { return [d[1], d[2]]; })[0] || [0, 0], [0, 0]);
  assert.ok(week.meta.queueSplitUnmatched.indexOf('A_Q_Main_RC') !== -1, 'the longer view names the queue it could not place');
});

// ── completeness ────────────────────────────────────────────────────────────

const FETCH = ['neonFetchDqeRows_', 'sheetFetchDqeRows_', 'dqeWindowRowSpan_',
  // thin wrappers: their callers are the readers
  'ahFetchDalRows_', 'agentDayFetchDalRows_', 'alertRowsForRange_', 'alertRowsForDate_'];
const DRIVEN = 'driven above';
const READERS = {
  'Data.gs computeSummary_': DRIVEN,
  'MissedCallsReport.gs computeMissedCallsReport_': DRIVEN,
  'IndividualReport.gs computeIndividualReport_': DRIVEN,
  'InsightsReport.gs computeInsights_': DRIVEN,
  'AgentHome.gs getAgentHome': DRIVEN,
  'AgentHome.gs getAgentHistory': DRIVEN,
  'AgentDay.gs getAgentDayStrip': DRIVEN,
  'Alerts.gs computeDeptAnswerRateForDate_': DRIVEN,
  'Digest.gs computeDigestWowDriver_': DRIVEN,
  'Util.gs computeActiveAgentsInRange_': DRIVEN,
  'CompanyOverview.gs getOverviewChartTrend': DRIVEN,
  'CompanyOverview.gs ovReadDqeRows_': DRIVEN + ' (getCompanyOverview\'s read stage)',
  'AgentDay.gs getAgentDay': DRIVEN,
  // Per-date callers of a function driven above.
  'Notifications.gs getAlertHistory': 'one computeDeptAnswerRateForDate_ per date inside a window read -- the Alerts test',
  'AlertReasons.gs runAlertReasons_': 'one computeDeptAnswerRateForDate_ per date inside a window read -- the Alerts test',
  // No department figure for a day comes out of these.
  'NeonRead.gs sheetFetchDqeRowsUncached_': 'the sheet read itself: rows, not figures (dal-cutover.test.js)',
  'NeonRead.gs compareDqeSources_': 'compares the two sources\' stored rows',
  'NeonRead.gs compareDqeBeforeAfter_': 'compares stored rows before and after a rebuild',
  'Data.gs qsMappingLive_': 'answers whether a department\'s queues matched in the last 28 days -- the verdict these tests rest on',
  'Digest.gs digestDayLanded_': 'asks whether one date has rows at all',
  'DqeSilenceWatch.gs dqeSilenceReadDay_': 'reads one date and counts its agents, all queues',
  'OrphanFix.gs computeOrphans_': 'names on no roster, over a fixed lookback',
  'SystemHealth.gs healthUnmappedQueueRow_': 'queue names no department claims, over a fixed lookback',
  'CompanyOverview.gs probeOverviewChartDates': 'editor probe: rows per date, all queues',
  'Diagnostics.gs probeBriefThresholds': 'editor probe over whole months; its spread is a research figure on no page',
};

test('completeness: every function that reads DQE rows is driven above or exempt with a reason', function () {
  const found = [];
  fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); }).forEach(function (f) {
    const text = fs.readFileSync(path.join(DASH, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
    text.split(/^(?=function )/m).forEach(function (block) {
      const m = /^function (\w+)\s*\(/.exec(block);
      if (!m || FETCH.indexOf(m[1]) !== -1) return;
      if (FETCH.some(function (n) { return new RegExp('\\b' + n + '\\(').test(block); })) found.push(f + ' ' + m[1]);
    });
  });
  assert.deepEqual(found.filter(function (k) { return !READERS[k]; }), [],
    'a new DQE reader: drive it in this suite, or list it in READERS with the reason a day in it cannot differ by window');
  assert.deepEqual(Object.keys(READERS).filter(function (k) { return found.indexOf(k) === -1; }), [], 'READERS names a function that no longer reads DQE rows');
});
