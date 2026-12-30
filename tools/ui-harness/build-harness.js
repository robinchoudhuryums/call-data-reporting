'use strict';
/**
 * Assembles the standalone browser harness: dashboard.html with the Apps
 * Script scriptlets replaced by literals, the styles/script includes inlined,
 * CDN libs pointed at local copies, and a google.script.run stub that serves
 * the generated payloads. Output: ./site/index.html (+ vendor/ + payloads/).
 */
const { withClock } = require('./clock.js');   // STH-7: pins today, here and in the page
const fs = require('fs');
const path = require('path');

const REPO = require('path').resolve(__dirname, '../../apps-script/department-dashboard');
const HERE = __dirname;
const SITE = path.join(HERE, 'site');
fs.mkdirSync(path.join(SITE, 'vendor'), { recursive: true });

// F7: copy the COMMITTED vendor bundles into the built site. They used to be a
// manual `cp` out of node_modules (README step), which meant a fresh checkout
// silently built a site whose Chart global was missing -- every chart then
// rendered through safeChart_'s "unavailable" path and the harness reported
// nothing useful. tests/unit/ui-harness-vendor.test.js pins these to the same
// versions dashboard.html loads from the CDN.
for (const f of ['chart.umd.js', 'datalabels.min.js', 'html2canvas-pro.min.js']) {
  const src = path.join(HERE, 'vendor', f);
  if (!fs.existsSync(src)) {
    console.error('missing committed vendor bundle: tools/ui-harness/vendor/' + f);
    process.exit(1);
  }
  fs.copyFileSync(src, path.join(SITE, 'vendor', f));
}

const role = process.argv[2] || 'admin';   // admin | manager
// RP-1 (#99): an optional VARIANT -- `paused` builds index-<role>-paused.html
// with outbound AND direct reporting paused by an admin (drive-paused.js).
// BRF-1 (#100): `brief` builds index-<role>-brief.html with the Insights brief
// released to managers (drive-brief-release.js).
const variant = process.argv[3] || '';
if (variant && variant !== 'paused' && variant !== 'brief') { console.error('unknown variant: ' + variant); process.exit(1); }

let html = withClock(fs.readFileSync(path.join(REPO, 'dashboard.html'), 'utf8'));

// #4 (Round-16): script.html is now an ASSEMBLER -- its body is a list of
// nested `include_('script-N-...')` scriptlets resolved server-side by the
// template-evaluating include_ (Code.gs). Mirror that here: recursively
// substitute nested include scriptlets with the named file's content, so the
// harness keeps booting the same assembled client the real page serves. A
// missing fragment file is a hard build error (it would be a render error in
// production too).
function resolveIncludes_(content) {
  return content.replace(/<\?!= include(Js)?_\('([\w-]+)'\) \?>/g, function (_, js, name) {
    const p = path.join(REPO, name + '.html');
    if (!fs.existsSync(p)) {
      console.error('include reference to missing file: ' + name + '.html');
      process.exit(1);
    }
    let body = fs.readFileSync(p, 'utf8');
    if (js) {
      // includeJs_: strip the fragment's own <script> wrapper (Code.gs does
      // the same) so the assembler's single script element stays single.
      const o = body.indexOf('<' + 'script>');
      const c = body.lastIndexOf('</' + 'script>');
      if (o === -1 || c === -1 || c <= o) {
        console.error('fragment ' + name + '.html is not script-tag wrapped');
        process.exit(1);
      }
      body = body.slice(o + 8, c);
    }
    return resolveIncludes_(body);
  });
}
const styles = resolveIncludes_(fs.readFileSync(path.join(REPO, 'styles.html'), 'utf8'));
const script = resolveIncludes_(fs.readFileSync(path.join(REPO, 'script.html'), 'utf8'));

// Payloads inlined as JS (fetch() would work over http, but inline is robust).
const P = {};
for (const f of fs.readdirSync(path.join(HERE, 'payloads'))) {
  P[f.replace('.json', '')] = JSON.parse(fs.readFileSync(path.join(HERE, 'payloads', f), 'utf8'));
}
const meta = P.meta;

const user = role === 'admin'
  ? { email: 'admin@ums.com', role: 'admin', department: null,
      departments: ['CSR', 'Sales', 'Spanish', 'Power', 'Billing'] }
  : { email: 'manager@ums.com', role: 'manager', department: 'CSR' };
// BRF-1 (#100): renderDashboard_ sends `briefManagers` to admins and managers.
user.briefManagers = variant === 'brief';

// The google.script mock. Chaining API + name-dispatched fixtures; unmocked
// RPCs invoke the FAILURE handler async (mirrors a server throw) and log.
const stub = `<script>
window.__HARNESS__ = { role: ${JSON.stringify(role)}, calls: [], unmocked: [],
  // UI-4: a driver sets failOnce[rpcName] = N to make the next N calls of that
  // RPC reach the FAILURE handler -- the only way a driver can see an error
  // state that a mocked success path never renders.
  failOnce: {} };
(function () {
  var ROLE = window.__HARNESS__.role;
  var P = ${JSON.stringify(P)};
  // Exposed so a DRIVER can assert a rendered control against the payload it
  // was served, rather than against a value hardcoded in the driver (which
  // drifts from the fixture silently). Harness-only: the real client has no
  // such global.
  window.__HARNESS_PAYLOADS__ = P;
  // QSV-5: the fixtures never mix bases (one queue mapping, no rename), so a
  // driver sets window.__QS_MIXED__ to have the three reports carry the
  // server's mixed-basis signal on otherwise real payloads.
  function qsMixed(out, kind) {
    if (!window.__QS_MIXED__ || !out || !out.meta) return out;
    out = JSON.parse(JSON.stringify(out));
    if (kind === 'summary') {
      out.meta.queueSplitPriorFellOpen = true;
      if (window.__QS_MIXED__ === 'two') out.meta.queueSplitPriorFellOpenDepts = ['CSR', 'Spanish'];
    } else {
      out.meta.queueSplitAllQueue = { prior: !!(out.meta.priorFrom && out.meta.priorTo), months: ['2026-04', '2026-05', '2026-06'] };
    }
    return out;
  }
  function spanDays(req) {
    if (!req || !req.from || !req.to) return 1;
    return Math.round((new Date(req.to) - new Date(req.from)) / 864e5) + 1;
  }
  var handlers = {
    getLatestDataDates: function () { return P.latestDates; },
    getLatestDataDate: function () { return P.latestDates.latest; },
    // Batch E2: View-as is a MANAGER payload server-side (personalizeOverview_
    // strips the admin-only fields, the tiles' outbound line among them), so
    // the mock serves the manager capture for it rather than the admin one.
    getCompanyOverview: function (req) {
      return P[(${JSON.stringify(role)} === 'admin' && !(req && req.viewAsDept)) ? 'ov-admin' : 'ov-manager'];
    },
    // F47: the YTD chart range, served the REAL getOverviewChartTrend payload
    // per viewer (the Company line is admin-only, and View-as is a manager).
    getOverviewChartTrend: function (req) {
      return P[(${JSON.stringify(role)} === 'admin' && !(req && req.viewAsDept)) ? 'ovytd-admin' : 'ovytd-manager'];
    },
    getDepartmentSummary: function (req) {
      var d = spanDays(req);
      // A dept with NO sub-queues, so the single-dept render + CSV stay covered.
      // Checked BEFORE the window branches: it is the department that decides
      // this payload's shape, not the range.
      if (req && req.department && req.department !== 'CSR') return P['summary-30d-sales'];
      // The Team Rings MTD window, by EXACT from/to -- ahead of the span-length
      // buckets, which would hand a 1-2-day-old month the single-day fixture
      // and make "MTD moves the numbers" unsatisfiable (2026-09-03).
      var latestIso = P.latestDates && P.latestDates.latest;
      if (req && !req.subScope && latestIso && P['summary-mtd']
          && req.to === latestIso && req.from === latestIso.slice(0, 8) + '01') {
        return P['summary-mtd'];
      }
      // Sub-queue scope: the 30-day window has all three scopes captured, so the
      // switcher's round-trip is exercised for real instead of always serving the
      // combined payload back. Other windows keep the single (combined) fixture.
      // The client no longer SENDS subScope (the switcher is retired), but the
      // server still honors it and gen-payloads still captures both, so these
      // stay -- a stub that silently stopped serving them would hide a
      // regression in a path the server still supports.
      if (d > 2 && d <= 45 && req && req.subScope === 'own')  return P['summary-30d-own'];
      if (d > 2 && d <= 45 && req && req.subScope === 'subs') return P['summary-30d-subs'];
      if (d <= 2) return P['summary-day'];
      if (d <= 45) return P['summary-30d'];
      return P['summary-ytd'];
    },
    // Batch D: the Outbound / Both view. The 30-day CSR window is served the
    // payload the REAL getDeptOutboundSummary produced in gen-payloads; any
    // other dept or window gets an empty-but-valid payload, so the view's
    // "no outbound calls" state renders instead of an unmocked call.
    getDeptOutboundSummary: function (req) {
      var p = P['dept-outbound-30d'];
      if (p && req && req.department === 'CSR' && req.from === p.meta.from && req.to === p.meta.to) return p;
      // Batch E1: the Insights Outbound fold's current + prior windows.
      var pw = (P['dept-outbound-windows'] || {})[(req && req.from) + '|' + (req && req.to)];
      if (pw && req.department === 'CSR') return pw;
      return { meta: { department: (req && req.department) || '', from: (req && req.from) || '', to: (req && req.to) || '',
          scopeDepts: [(req && req.department) || ''], available: true, fallbackSource: null, fallbackThrough: null,
          coverageStart: '2026-07-10', offRosterAgents: 0, briefRingSec: 8, cacheHit: false, computeMs: 3 },
        agents: [], totals: { agents: 0, obTotal: 0, obConnected: 0, obConnectRate: null, obTalkSec: 0, obAttSec: 0,
          attempts: 0, obPerDay: null, obPerDayPlaced: 0, obPerDayAgentDays: 0 }, deptGroups: null };
    },
    getMissedCallsReport: function (req) {
      return spanDays(req) <= 2 ? P['missed-day'] : P['missed-30d'];
    },
    // QV-2: the day quick view's ONE request -- composed from the three
    // endpoints' own mocks, exactly as DayQuickView.gs composes the real ones
    // (each part a one-day window; outbound only when asked for).
    getDayQuickView: function (req) {
      var days = {};
      ((req && req.dates) || []).forEach(function (d) {
        var r = { department: req.department, from: d, to: d };
        days[d] = { summary: handlers.getDepartmentSummary(r), missed: handlers.getMissedCallsReport(r),
                    outbound: req.outbound ? handlers.getDeptOutboundSummary(r) : null, errors: {} };
      });
      return { meta: { department: req.department, dates: (req && req.dates) || [], computeMs: 9, partMs: {} }, days: days };
    },
    getIndividualReportInit: function () { return P['ir-init']; },
    // IRD-1: one agent alone is its own payload; its Direct calls section too.
    getIndividualReport: function (req) { return P[(req && (req.agents || []).join() === 'Anna Reyes') ? 'ir-report-one' : 'ir-report']; },
    getIndividualDirect: function (req) { return P[(req && (req.agents || []).length === 1) ? 'ir-direct-one' : 'ir-direct-two']; },
    getInsightsReportInit: function () { return P['insights-init']; },
    // R17d: span-aware, like getDepartmentSummary. The dept page's default
    // window is a single day (INV-43), and only that payload exercises the
    // calendar's year-to-date fallback -- one fixture for every span pinned
    // the region to a 30-day shape it rarely renders in practice.
    getInsightsReport: function (req) {
      // E5 / ST4: route by department -- the cross-state driver switches CSR -> Sales.
      var sales = req && req.department === 'Sales';
      if (spanDays(req) <= 2) return P[sales ? 'insights-day-sales' : 'insights-day'];
      return P[sales ? 'insights-sales' : 'insights'];
    },
    // D1: the Direct Calls report -- a dept run is clamped + gappy, the
    // company run is clean (its prior chips render).
    getDirectCallerDepts: function () { return P['direct-callers']; },   // DWC-1 (admin only)
    getDirectCallReport: function (req) { return P[(req && req.department) ? 'direct-30d' : 'direct-all-clean']; },
    // SB-5 (owner 2026-10-28): the Inbound report had no mock, so no gate ever
    // rendered it. Company view and a dept view, each with total = answered +
    // abandoned + missed (the three dispositions), and the company view's
    // abandon stages (queue / phone menu / person's line).
    getInboundReport: function (req) {
      const dept = (req && req.department) || '';
      const kp = function (t, a, ab, mi, ivr, dir, hold, xu) {
        return { total: t, answered: a, abandoned: ab, missed: mi, abandonedOnHold: hold,
          onHoldTransferIn: dept ? 0 : 4, onHoldTransferOut: 0, xferUnanswered: xu, xferUnansweredLinked: Math.floor(xu / 2),
          abandonedIvr: ivr, abandonedDirect: dir, anonymous: 55, avgWaitSec: 48, avgHoldSec: 112,
          abandonRate: Math.round(ab / t * 1000) / 10, answerRate: Math.round(a / t * 1000) / 10 };
      };
      const k = dept ? kp(1200, 1050, 90, 60, 0, 0, 22, 5) : kp(4120, 3410, 402, 308, 120, 38, 61, 14);
      const p = dept ? kp(1150, 1001, 95, 54, 0, 0, 20, 6) : kp(3990, 3300, 410, 280, 118, 36, 58, 12);
      // EXC-2: the fixture's exception day, when the asked window spans it
      // (the server's exceptionDaysNoteFor_ shape; the SQL side is unit-pinned).
      const excD = ${JSON.stringify(meta.excDate)};
      const excIn = req && req.from && req.to && req.from <= excD && excD <= req.to && !req.includeExceptionDays;
      return { meta: { from: (req && req.from) || '2026-09-28', to: (req && req.to) || '2026-10-27', department: dept || null,
          companyView: !dept, available: true, unmapped: false, priorFrom: '2026-08-28', priorTo: '2026-09-25',
          exceptionDays: excIn ? [{ date: excD, reason: '8x8 outage' }] : undefined },
        kpis: k, kpisPrior: p, byInsurer: [], byDialIn: [], byQueue: [], byDialInInsurer: [], daily: [],
        outsideWindow: { calls: 0, abandoned: 0, answered: 0, abandonedPct: 0, beforeCalls: 0, beforeAbandoned: 0, afterCalls: 0, afterAbandoned: 0 } };
    },
    getMissedCallsSlice: function () { return P['missed-slice']; },
    getQcdAllDepartments: function () { return P['qcd-alldept']; },
    getEscalationsBadge: function () { return { available: true, open: 3, review: 2, overdue: 1, linked: 1 }; },   // ESC-L1: one open linked copy
    getEscalationsInit: function () { var e = JSON.parse(JSON.stringify(P['esc-init'])); if (ROLE==='manager'){e.role='manager';e.isAdmin=false;e.department='CSR';e.departments=['CSR'];} return e; },
    getEscalations: function () { return P[ROLE==='manager' ? 'esc-list-mgr' : 'esc-list']; },
    getEscalationActivity: function (req) {
      // ESC-L2: the linked escalation 101's trail is the whole group's thread.
      var a = JSON.parse(JSON.stringify(P['esc-activity']));
      if (req && String(req.id) === '101') {
        a.linked = true;
        a.rows = (a.rows || []).map(function (r) { r.department = 'CSR'; r.removed = false; return r; })
          .concat([{ action: 'comment', actor: 'power.mgr@ums.com', at: '2026-01-01 09:00:00', detail: 'This is not a Power order.', department: 'Power', removed: true },
                   { action: 'removed', actor: 'admin@ums.com', at: '2026-01-01 10:00:00', detail: 'Power removed from this escalation (was pending): Dispute upheld', department: 'Power', removed: true }]);
      }
      // ESC-S1: escalation 100's thread is served from the OFFLINE copy.
      if (req && String(req.id) === '100') {
        return { available: true, snapshotAsOf: '2026-01-01T08:00:00.000Z',
          rows: [{ action: 'comment', actor: 'mgr@ums.com', at: '2026-01-01 07:00:00', detail: 'Vendor ETA requested', shortened: true }] };
      }
      return a;
    },
    deleteEscalation: function (req) { return { deleted: (req && req.allLinked) ? 2 : 1 }; },   // 2a: drive-admin confirms + deletes one card
    updateEscalationComment: function () { return { ok: true }; },   // CCX-1: drive-admin saves a comment, then checks the drafts survive the reload
    createEscalation: function (req) {   // ESC-L1: drive-admin logs a two-department linked escalation
      var d = (req && req.departments) || [req && req.department];
      return { id: 'new-1', ids: d.map(function (x, i) { return 'new-' + (i + 1); }), groupId: d.length > 1 ? 'grp-new' : null };
    },
    linkEscalationDepartment: function (req) { return { id: req && req.id, newId: 'new-link', groupId: 'grp-101' }; },   // ESC-L2
    restoreEscalationDepartment: function (req) { return { id: req && req.id, department: 'Power', status: 'pending' }; },   // ESC-L3
    removeEscalationDepartment: function (req) { return { id: req && req.id, department: 'CSR' }; },                  // ESC-L2
    moveEscalation: function (req) { return { id: req && req.id, from: 'CSR', to: req && req.department }; },   // ESC-R1: drive-admin moves one card
    getAlertsInit: function () { return P['alerts-init']; },
    // Step 5a: the Notifications page. Inline fixtures; the server shapes are
    // pinned by tests/unit/notifications.test.js. The stricter-only refusal is
    // mirrored here so drive-notify can assert the message reaches the user.
    getAlertHistory: function (req) {
      const days = ['2026-08-19', '2026-08-18', '2026-08-17', '2026-08-14', '2026-08-13'];
      const pcts = [71.2, 84.5, null, 79.9, 88.1];
      return { department: (req && req.department) || 'CSR', active: true, threshold: 85, adminThreshold: 85,
        managerThreshold: null, source: 'admin', managerLayerOn: false, firedCount: 3, assessedCount: 4,
        days: days.map(function (d, i) {
          return { date: d, rung: pcts[i] == null ? 0 : 100, answered: 0, missed: 0, pct: pcts[i],
            verdict: pcts[i] == null ? 'no-data' : (pcts[i] < 85 ? 'would-fire' : 'quiet'), skipped: false,
            logged: i === 0 ? { status: 'sent', triggeredBy: 'daily-trigger' } : null };
        }) };
    },
    sendAlertTest: function (req) {
      return { sentTo: 'admin@ums.com', department: req && req.department, date: req && req.date,
        pct: 71.2, threshold: 85, wouldFire: true };
    },
    setNotifyManagerEdit: function (req) { return { enabled: !!(req && req.enabled) }; },
    // Step 5c: the reason rules + a Preview with one dept row and two reason rows.
    saveAlertReasonRule: function (req) {
      if (req && req.agentLowDays !== '' && Number(req.agentLowDays) < 2) throw new Error('The number of workdays must be from 2 to 20.');
      const r = {};
      if (req && req.agentLowThreshold !== '') r.agentLow = { threshold: Number(req.agentLowThreshold), days: Number(req.agentLowDays) };
      if (req && req.callbacksMin !== '') r.callbacks = { minCallers: Number(req.callbacksMin) };
      const rules = {}; if (Object.keys(r).length) rules[req.department] = r;
      return { rules: rules };
    },
    previewAlerts: function (req) {
      return [
        { department: 'CSR', status: 'above-threshold', answerRate: 91.2, threshold: 85, recipients: ['csr.mgr@ums.com'], notes: 'Above threshold; no alert sent' },
        { department: 'CSR', reason: 'agent-low', status: 'would-send', answerRate: null, threshold: 40, recipients: [],
          notes: '1 agent(s) below 40% on each of the last 5 workdays (2026-08-13..2026-08-19): Test Agent (preview)' },
        { department: 'CSR', reason: 'callbacks', status: 'quiet', answerRate: null, threshold: 2, recipients: [],
          notes: '1 of 14 caller(s) who could not get through on 2026-08-18 were not called back by the end of 2026-08-19' },
      ];
    },
    getNotifyRules: function () {
      return { enabled: true, rules: [{ department: 'CSR', hasAlert: true, active: true, adminThreshold: 85,
        managerThreshold: null, managerBy: '', managerAt: '', effectiveThreshold: 85, effectiveSource: 'admin',
        coaching: { admin: { maxTeamRatioPct: 50, behindPts: 5, minMissed: 20 }, stored: {},
                    effective: { maxTeamRatioPct: 50, behindPts: 5, minMissed: 20 } } }] };
    },
    saveNotifyManagerRule: function (req) {
      const v = req && req.alertThreshold;
      if (v !== '' && v != null && Number(v) < 85) {
        throw new Error("Managers can only make this rule stricter: the admin's value is 85%, so choose 85% or higher.");
      }
      const cb = req && req.coachBehindPts;
      if (cb !== '' && cb != null && Number(cb) > 5) {
        throw new Error("Managers can only make this rule stricter: the admin's value is 5 pts, so choose 5 pts or lower.");
      }
      const mv = (v === '' || v == null) ? null : Number(v);
      const st = {}, eff = { maxTeamRatioPct: 50, behindPts: 5, minMissed: 20 };
      if (req && req.coachRatioPct) { st.maxTeamRatioPct = Number(req.coachRatioPct); eff.maxTeamRatioPct = Math.max(50, st.maxTeamRatioPct); }
      if (cb !== '' && cb != null) { st.behindPts = Number(cb); eff.behindPts = Math.min(5, st.behindPts); }
      if (req && req.coachMinMissed) { st.minMissed = Number(req.coachMinMissed); eff.minMissed = Math.min(20, st.minMissed); }
      return { enabled: true, rules: [{ department: (req && req.department) || 'CSR', hasAlert: true, active: true, adminThreshold: 85,
        managerThreshold: mv, managerBy: 'manager@ums.com', managerAt: '2026-08-20T12:00:00Z',
        effectiveThreshold: mv == null ? 85 : Math.max(85, mv), effectiveSource: mv != null && mv > 85 ? 'manager' : 'admin',
        coaching: { admin: { maxTeamRatioPct: 50, behindPts: 5, minMissed: 20 }, stored: st, effective: eff } }] };
    },
    getDigestsInit: function () { return P['digests-init']; },
    getQueueReportInit: function () { return P['queuereport-init']; },
    // #81: the exception-day editor -- the REAL init, then an in-memory list
    // so save / remove round-trip the way the server's do.
    getExceptionDaysInit: function () {
      if (!window.__EXC_STATE__) window.__EXC_STATE__ = JSON.parse(JSON.stringify(P['exception-init']));
      return window.__EXC_STATE__;
    },
    saveExceptionDay: function (req) {
      var st = window.__EXC_STATE__ || (window.__EXC_STATE__ = JSON.parse(JSON.stringify(P['exception-init'])));
      if (!req || !req.reason) throw new Error('Say why this day is excluded');
      st.days = st.days.filter(function (d) { return d.date !== req.date; });
      st.days.unshift({ date: req.date, depts: req.departments || [], reason: req.reason, active: true,
        addedBy: 'admin@ums.com', addedAt: '2026-10-22T00:00:00Z' });
      return st;
    },
    removeExceptionDay: function (req) {
      var st = window.__EXC_STATE__ || (window.__EXC_STATE__ = JSON.parse(JSON.stringify(P['exception-init'])));
      st.days = st.days.filter(function (d) { return d.date !== (req && req.date); });
      return st;
    },
    // HOL-1 (#27): the company-holiday tab -- the REAL init (its suggestions
    // included), then an in-memory list keyed on row + dates like the server's.
    getCompanyHolidaysInit: window.__holInit__ = function () {
      var st = window.__HOL_STATE__ || (window.__HOL_STATE__ = JSON.parse(JSON.stringify(P['holiday-init'])));
      st.inForce = [];
      st.holidays.forEach(function (r) { if (r.active) st.inForce = st.inForce.concat(r.ranges); });
      st.suggestions.forEach(function (s) {
        var hit = st.holidays.filter(function (r) { return r.ranges.some(function (g) { return s.date >= g.from && s.date <= g.to; }); })[0];
        s.listed = hit ? (hit.active ? 'active' : 'off') : '';
        if (hit) s.preselect = false;
      });
      return JSON.parse(JSON.stringify(st));
    },
    addCompanyHolidays: function (req) {
      window.__holInit__();
      var st = window.__HOL_STATE__;
      req.holidays.forEach(function (d) {
        var to = d.to || d.from;
        st.holidays.push({ row: st.holidays.length + 2, dates: d.from === to ? d.from : d.from + '..' + to,
          ranges: [{ from: d.from, to: to }], label: d.label, active: true, notes: '' });
      });
      return window.__holInit__();
    },
    updateCompanyHoliday: function (req) {
      var r = window.__HOL_STATE__.holidays.filter(function (x) { return x.row === req.row && x.dates === req.was; })[0];
      if (!r) throw new Error('The list has changed since you opened it');
      if (typeof req.active === 'boolean') r.active = req.active;
      else { var to = req.to || req.from; r.label = req.label; r.ranges = [{ from: req.from, to: to }]; r.dates = req.from === to ? req.from : req.from + '..' + to; }
      return window.__holInit__();
    },
    removeCompanyHoliday: function (req) {
      var st = window.__HOL_STATE__;
      st.holidays = st.holidays.filter(function (x) { return !(x.row === req.row && x.dates === req.was); });
      st.holidays.forEach(function (x, i) { x.row = i + 2; });
      return window.__holInit__();
    },
    // P7 (#94): the partial-day editor -- the REAL init, then an in-memory list
    // so save / remove round-trip the way the server's do.
    getPartialDaysInit: function () {
      if (!window.__PD_STATE__) window.__PD_STATE__ = JSON.parse(JSON.stringify(P['partial-init']));
      return window.__PD_STATE__;
    },
    savePartialDay: function (req) {
      var st = window.__PD_STATE__ || (window.__PD_STATE__ = JSON.parse(JSON.stringify(P['partial-init'])));
      if (!req || !req.agent) throw new Error('Choose an agent.');
      st.days = st.days.filter(function (d) { return !(d.date === req.date && d.agent === req.agent); });
      st.days.unshift({ date: req.date, agent: req.agent, credit: Number(req.credit), reason: req.reason,
        addedBy: 'admin@ums.com', addedAt: '2026-11-16T00:00:00Z' });
      return st;
    },
    removePartialDay: function (req) {
      var st = window.__PD_STATE__ || (window.__PD_STATE__ = JSON.parse(JSON.stringify(P['partial-init'])));
      st.days = st.days.filter(function (d) { return !(d.date === (req && req.date) && d.agent === (req && req.agent)); });
      st.reviewed = (st.reviewed || []).filter(function (d) { return !(d.date === (req && req.date) && d.agent === (req && req.agent)); });
      return st;
    },
    // P9: the suggestions are the REAL getPartialDaySuggestions payload for
    // CSR (gen-payloads); another department has nothing to suggest. A
    // dismissal joins the reviewed list, as the server's does.
    getPartialDaySuggestions: function (req) {
      var p = JSON.parse(JSON.stringify(P['partial-suggest']));
      if (!req || req.department !== p.department) { p.department = (req && req.department) || ''; p.suggestions = []; p.judged = 0; p.notJudged = []; }
      return p;
    },
    savePartialDays: function (req) {
      var st = window.__PD_STATE__ || (window.__PD_STATE__ = JSON.parse(JSON.stringify(P['partial-init'])));
      if (!req || !req.reason) throw new Error('Choose a reason.');
      (req.items || []).forEach(function (it) {
        st.days = st.days.filter(function (d) { return !(d.date === it.date && d.agent === it.agent); });
        st.reviewed = (st.reviewed || []).filter(function (d) { return !(d.date === it.date && d.agent === it.agent); });
        st.days.unshift({ date: it.date, agent: it.agent, credit: Number(it.credit), reason: req.reason,
          addedBy: 'admin@ums.com', addedAt: '2026-11-16T00:00:00Z' });
      });
      st.saved = (req.items || []).length;
      return st;
    },
    dismissPartialDaySuggestion: function (req) {
      var st = window.__PD_STATE__ || (window.__PD_STATE__ = JSON.parse(JSON.stringify(P['partial-init'])));
      st.reviewed = st.reviewed || [];
      st.reviewed.unshift({ date: req.date, agent: req.agent, addedBy: 'admin@ums.com', addedAt: '2026-11-16T00:00:00Z' });
      return st;
    },
    // CLR-1 / CLR-2: Caller Lookup. Three replies the driver picks with
    // window.__CL_CASE__ (+ 'hole', CLR-3): the owner's case (Neon unreachable, tab copies frozen
    // weeks back, two calls found in the raw call data), current records, and
    // nothing found while the records are behind. No reply carries a number.
    getCallerLookup: function (req) {
      var from = (req && req.from) || '2026-07-01', to = (req && req.to) || '2026-08-19';
      var kind = window.__CL_CASE__ || 'degraded';
      var slow = kind === 'slow';   // SIG-8: Neon was up and the query timed out
      if (slow) kind = 'degraded';
      var meta = { from: from, to: to, available: true, configured: true, matches: 0, truncated: false,
        inboundAvailable: true, outboundAvailable: true, outboundMatches: 0, historyAvailable: true,
        dataThrough: '2026-08-19', generatedAt: '2026-08-20T12:00:00Z' };
      if (kind === 'current') {
        meta.recordsThrough = { inbound: '2026-08-19', outbound: '2026-08-19' };
        meta.recordsBehind = null;
        meta.raw = { available: true, dates: [], unreached: [], reason: '' };
        meta.matches = 1;
        return { meta: meta, rawCalls: [], outboundCalls: [], outboundHistory: [],
          calls: [{ callDate: '2026-08-18', callStart: '07:10:00', callId: 'c1', disposition: 'answered', entryQueue: 'A_Q_CSR',
            finalQueue: 'A_Q_CSR', firstAgent: 'Anna Agent', waitSeconds: 20, holdSeconds: 0, journey: null }] };
      }
      if (kind === 'hole') {   // CLR-3: the newest date is current, two workdays in the middle are absent
        meta.recordsThrough = { inbound: '2026-08-19', outbound: '2026-08-19' };
        meta.recordsBehind = null; meta.recordsMissing = ['2026-08-11', '2026-08-12'];
        meta.raw = { available: true, dates: ['2026-08-12'], unreached: [], reason: '' };
        meta.matches = 1;
        return { meta: meta, rawCalls: [], outboundCalls: [], outboundHistory: [],
          calls: [{ callDate: '2026-08-18', callStart: '07:10:00', callId: 'c1', disposition: 'answered', entryQueue: 'A_Q_CSR',
            finalQueue: 'A_Q_CSR', firstAgent: 'Anna Agent', waitSeconds: 20, holdSeconds: 0, journey: null }] };
      }
      meta.recordsThrough = { inbound: '2026-07-28', outbound: '2026-07-30' };
      meta.recordsBehind = { from: '2026-07-29', to: '2026-08-19' };
      if (kind === 'empty') {
        meta.raw = { available: false, dates: [], unreached: [], reason: 'not-configured' };
        return { meta: meta, calls: [], outboundCalls: [], outboundHistory: [], rawCalls: [] };
      }
      meta.fallbackSource = 'sheet'; meta.fallbackThrough = '2026-07-28'; meta.historyAvailable = false;
      if (slow) meta.fallbackReason = 'timeout';
      meta.raw = { available: true, dates: ['2026-08-10', '2026-08-11', '2026-08-12', '2026-08-13', '2026-08-14',
        '2026-08-17', '2026-08-18', '2026-08-19'], unreached: [], reason: '' };
      meta.matches = 1;
      return { meta: meta, outboundCalls: [], outboundHistory: [],
        calls: [{ callDate: '2026-07-27', callStart: '08:05:00', callId: 'c0', disposition: 'answered', entryQueue: 'A_Q_CSR',
          finalQueue: 'A_Q_CSR', firstAgent: 'Anna Agent', waitSeconds: 12, holdSeconds: 0, journey: null }],
        rawCalls: [
          { callDate: '2026-08-18', callStart: '09:30:00', dir: 'out', answered: true, talkSeconds: 185, people: ['Bob Agent'], legs: 1 },
          { callDate: '2026-08-17', callStart: '07:45:10', dir: 'in', answered: false, talkSeconds: 0, people: [], legs: 1 }] };
    },
    // P11: the callback worklist. The list is the REAL getCallbackWorklist
    // payload (no number in it); a lookup answers one call at a time: the
    // pending caller's number, "could not be confirmed" for the missed one,
    // and the server's refusal when the driver sets window.__CBW_FAIL__.
    getCallbackWorklist: function (req) {
      var d = JSON.parse(JSON.stringify(P['callback-worklist']));
      d.meta.managersMayReveal = !!window.__CBW_MGR__;
      if (req && req.department) { d.meta.department = req.department; d.meta.companyView = false;
        if (req.department !== 'CSR') d.rows = []; }
      return d;
    },
    revealCallbackNumber: function (req) {
      if (window.__CBW_FAIL__) throw new Error('That call is not on the callback worklist any more (it may have been called back). Refresh the list.');
      if (req && req.callId === P['callback-worklist-ids'].missed) return { ok: false, state: 'unconfirmed' };
      return { ok: true, state: 'found', number: '(214) 555-0101' };
    },
    setCallbackNumbersForManagers: function (on) { window.__CBW_MGR__ = on === true; return { managersMayReveal: on === true }; },
    // TR-1: the REAL getTransferRetries over gen-phase3's fake journeys; a
    // department pick filters the same cases the way the server does.
    getTransferRetriesInit: function () { return P['transfer-retries-init']; },
    getTransferRetries: function (req) {
      var d = JSON.parse(JSON.stringify(P['transfer-retries']));
      if (req && req.dept) { d.cases = d.cases.filter(function (c) { return c.dept === req.dept; }); d.meta.dept = req.dept;
        d.summary.cases = d.cases.length;
        // P3: the department filter applies to the redirect list too.
        d.redirects = (d.redirects || []).filter(function (c) { return c.dept === req.dept; });
        d.summary.redirects = d.redirects.length; d.summary.redirectsTaken = 0; d.summary.redirectFirsts = []; }
      return d;
    },
    getOrphanFixInit: function () { return P['orphan-init']; },
    // DCA-7: "Not an agent" -- echoes the names back as the stored list.
    setOrphanIgnored: function (req) {
      var names = (req && req.names) || [];
      return { changed: names.slice(), skipped: 0, ignored: (req && req.ignored === false) ? [] : names.slice().sort(), log: [] };
    },
    getDeptConfigInit: function () { return P['deptconfig-init']; },
    // DCD-1: the bulk save reports what it wrote (the server re-derives the list).
    saveDeptConfigDefaults: function () {
      var l = (P['deptconfig-init'] && P['deptconfig-init'].defaultsToSave) || [];
      return { saved: l.slice(), failed: [], skippedInactive: [], warnings: [] };
    },
    getAccessControlInit: function () { return P['access-init']; },
    getSystemHealth: function () { return P['health']; },
    getUiFlags: function () { return P['ui-flags']; },
    // BRF-1 (#100): the Health page's "Released to managers" switch.
    getInsightsBriefRelease: function () { return { enabled: !!(window.__USER__ && window.__USER__.briefManagers) }; },
    saveInsightsBriefRelease: function (req) { return { enabled: !!(req && req.enabled === true) }; },
    // Batch G: outbound report. Inline fixture; the payload shape is pinned
    // server-side by tests/unit/outbound-report.test.js.
    getOutboundReport: function (req) {
      const out = {
        meta: { from: (req && req.from) || '2026-07-21', to: (req && req.to) || '2026-08-19',
          department: (req && req.department) || '', companyView: !(req && req.department),
          available: true, vetting: true, callbackWindowDays: 3,
          coverageStart: '2026-08-15', unrosteredAgents: 1, offRosterAgents: 0,
          cacheHit: false, computeMs: 12 },
        // v3 (the six-point round): the ring split, both callback rates, the
        // delay distribution and the abandon-hour cut all ship now, so the
        // driver can assert the two new strips actually RENDER.
        kpis: { agents: 2, obTotal: 61, obConnected: 44, obConnectRate: 72.1,
          obTalkSec: 9120, obAttSec: 207, attempts: 70,
          obUnconnectedBrief: 6, obUnconnectedReal: 10, obUnconnectedUnknown: 1,
          briefRingSec: 8 },
        kpisPrior: { agents: 2, obTotal: 50, obConnected: 35, obConnectRate: 70,
          obTalkSec: 8000, obAttSec: 229, attempts: 60,
          obUnconnectedBrief: 5, obUnconnectedReal: 9, obUnconnectedUnknown: 1,
          briefRingSec: 8 },
        // CE-1: the callback figures are contact EPISODES (OutboundReport.gs
        // obCallbackEpisodes_). own + gotThrough + other + pending + none ===
        // episodes on the block, every per-dept row and the total.
        callback: Object.assign({
          abandonedTotal: 25, abandonedAnonymous: 5, queueAbandons: 25, queueAnonymous: 5,
          abandonedTracked: 20, phoneMenuAbandons: 0, directLineAbandons: 0,
          episodes: 18, attempts: 20, repeatEpisodes: 2,
          own: 10, ownConnected: 6, gotThrough: 2, other: 3, otherConnected: 2, pending: 1, none: 2,
          ownPct: 55.6, ownConnectedPct: 33.3, gotThroughPct: 11.1, otherPct: 16.7,
          pendingPct: 5.6, nonePct: 11.1,
          medianCallbackSec: 1980,
          delayBuckets: { m15: 4, h1: 3, h4: 2, d1: 1, later: 0 } },
          // The company view also counts the hang-ups that reached no queue.
          (req && req.department) ? {} : { abandonedTotal: 77, abandonedAnonymous: 9,
            phoneMenuAbandons: 40, directLineAbandons: 12 }),
        callbackPrior: { episodes: 16, own: 8, ownPct: 50, ownConnectedPct: 31.3,
          otherPct: 12.5, gotThroughPct: 6.3 },
        callbackByHour: [
          { hour: 6, episodes: 5, own: 4, ratePct: 80 },
          { hour: 7, episodes: 8, own: 4, ratePct: 50 },
          { hour: 8, episodes: 2, own: 0, ratePct: 0 },
          { hour: 11, episodes: 3, own: 2, ratePct: 66.7 },
        ],
        daily: [
          { date: '2026-08-17', episodes: 7, own: 5, other: 1, ratePct: 71.4 },
          { date: '2026-08-18', episodes: 6, own: 3, other: 1, ratePct: 50 },
          { date: '2026-08-19', episodes: 5, own: 2, other: 1, ratePct: 40 },
        ],
        // CB-1 on CE-1: the per-dept callback table rides the COMPANY view only
        // (the client sends department '' for "All departments"). Shaped like
        // obEpByDept_'s output: a parent + an indented child, a plain dept,
        // and the unmapped row -- every branch of the renderer.
        callbackByDept: (req && req.department) ? null : {
          rows: [
            { dept: 'CSR', unmapped: false, parent: null, episodes: 10, attempts: 11, repeatEpisodes: 1,
              own: 6, ownConnected: 4, gotThrough: 1, other: 1, otherConnected: 0, pending: 1, none: 1,
              ownPct: 60, ownConnectedPct: 40, gotThroughPct: 10, otherPct: 10, pendingPct: 10, nonePct: 10,
              medianCallbackSec: 1500, abandonedAnonymous: 2, excludedFromTotal: true,   // CBX-1
              byCaller: [{ label: 'CSR', kind: 'own', calledBack: 5, connected: 3 },
                         { label: 'Spanish', kind: 'own', calledBack: 1, connected: 1 },
                         { label: 'Billing', kind: 'other', calledBack: 1, connected: 0 }],
              tallies: { multiRoster: 1, unrostered: 0, noAgent: 0 } },
            { dept: 'Spanish', unmapped: false, parent: 'CSR', episodes: 3, attempts: 3, repeatEpisodes: 0,
              own: 1, ownConnected: 1, gotThrough: 0, other: 1, otherConnected: 0, pending: 0, none: 1,
              ownPct: 33.3, ownConnectedPct: 33.3, gotThroughPct: 0, otherPct: 33.3, pendingPct: 0, nonePct: 33.3,
              medianCallbackSec: 900, abandonedAnonymous: 0, excludedFromTotal: true,   // CBX-1
              byCaller: [{ label: 'Spanish', kind: 'own', calledBack: 1, connected: 1 },
                         { label: 'Billing', kind: 'other', calledBack: 1, connected: 0 }],
              tallies: { multiRoster: 0, unrostered: 0, noAgent: 0 } },
            { dept: 'Sales', unmapped: false, parent: null, episodes: 5, attempts: 6, repeatEpisodes: 1,
              own: 4, ownConnected: 2, gotThrough: 1, other: 0, otherConnected: 0, pending: 0, none: 0,
              ownPct: 80, ownConnectedPct: 40, gotThroughPct: 20, otherPct: 0, pendingPct: 0, nonePct: 0,
              medianCallbackSec: 2400, abandonedAnonymous: 3,
              byCaller: [{ label: 'Sales', kind: 'own', calledBack: 4, connected: 2 }],
              tallies: { multiRoster: 0, unrostered: 0, noAgent: 0 } },
            { dept: 'Not mapped to a department', unmapped: true, parent: null, episodes: 3, attempts: 3,
              repeatEpisodes: 0, own: 0, ownConnected: 0, gotThrough: 0, other: 2, otherConnected: 0,
              pending: 0, none: 1, ownPct: 0, ownConnectedPct: 0, gotThroughPct: 0, otherPct: 66.7,
              pendingPct: 0, nonePct: 33.3, medianCallbackSec: null, abandonedAnonymous: 0,
              byCaller: [{ label: 'No agent recorded', kind: 'other', calledBack: 2, connected: 0 }],
              tallies: { multiRoster: 0, unrostered: 0, noAgent: 2 } },
          ],
          excludedDepts: ['CSR', 'Spanish'],   // CBX-1 (cosmetic here: the mock total is not re-derived)
          total: { excludedEpisodes: 10, episodes: 18, attempts: 20, repeatEpisodes: 2, own: 10, ownConnected: 6,
            gotThrough: 2, other: 3, otherConnected: 2, pending: 1, none: 2,
            ownPct: 55.6, ownConnectedPct: 33.3, gotThroughPct: 11.1, otherPct: 16.7,
            pendingPct: 5.6, nonePct: 11.1, medianCallbackSec: 1980,
            mappedEpisodes: 15, mappedOwn: 10, mappedOwnPct: 66.7,
            abandonedAnonymous: 5, phoneMenuAbandons: 40, directLineAbandons: 12 },
          unmappedQueues: [{ queue: 'a_q_mystery', tracked: 3, total: 3 }],
          unmappedQueueCount: 1,
        },
        agents: (req && req.department === 'Sales') ? [
          // PC-12: a PARENT dept's view -- its own roster AND its sub-queue's,
          // each row tagged with the in-scope dept it groups under.
          { agent: 'Sam Seller', dept: 'Sales', scopeDept: 'Sales', obTotal: 30, obConnected: 20,
            obConnectRate: 66.7, obTalkSec: 4000, obAttSec: 200, attempts: 33,
            obUnconnectedBrief: 3, obUnconnectedReal: 7, obUnconnectedUnknown: 0 },
          { agent: 'Pat Papper', dept: 'PAP', scopeDept: 'PAP', obTotal: 12, obConnected: 9,
            obConnectRate: 75, obTalkSec: 1800, obAttSec: 200, attempts: 14,
            obUnconnectedBrief: 1, obUnconnectedReal: 2, obUnconnectedUnknown: 0 },
          { agent: 'Sue Seller', dept: 'Sales', scopeDept: 'Sales', obTotal: 8, obConnected: 5,
            obConnectRate: 62.5, obTalkSec: 900, obAttSec: 180, attempts: 9,
            obUnconnectedBrief: 1, obUnconnectedReal: 2, obUnconnectedUnknown: 0 },
        ] : [
          { agent: 'Test Agent', dept: 'CSR', obTotal: 40, obConnected: 30,
            obConnectRate: 75, obTalkSec: 6000, obAttSec: 200, attempts: 45,
            obUnconnectedBrief: 4, obUnconnectedReal: 6, obUnconnectedUnknown: 0 },
          { agent: 'Ghost Dialer', dept: 'Unrostered', obTotal: 21, obConnected: 14,
            obConnectRate: 66.7, obTalkSec: 3120, obAttSec: 223, attempts: 25,
            obUnconnectedBrief: 2, obUnconnectedReal: 4, obUnconnectedUnknown: 1 },
        ],
      };
      // PC-12: the dept view's in-scope list (the server's meta.scopeDepts).
      if (req && req.department) out.meta.scopeDepts = req.department === 'Sales' ? ['Sales', 'PAP'] : [req.department];
      // EXC-3 (#81 phase 3): the server names the exception days its callback
      // figures leave out (obExcNote_'s shape) when the window holds one.
      const excCbD = ${JSON.stringify(meta.excDate)};
      if (excCbD && out.meta.from <= excCbD && excCbD <= out.meta.to) {
        out.callback.exceptionDays = [{ date: excCbD, reason: '8x8 outage' }];
      }
      return out;
    },
    // F-e: coaching worklist (admin-only until released). Inline fixture --
    // small and stable; the payload shape itself is pinned server-side by
    // tests/unit/coaching.test.js.
    // 6d: agent-day view. Inline fixture -- the payload shape is pinned
    // server-side by tests/unit/agent-day.test.js. Deliberately a FULL-tier
    // day with a role mix, so the driver exercises every card branch.
    getAgentDay: function (req) {
      return {
        meta: { agentName: (req && req.agentName) || 'Test Agent', date: (req && req.date) || '2026-08-19',
          department: 'CSR', unrostered: false, rosterHomes: ['CSR'],
          available: true, tier: 'full', degradedReason: null,
          journeyHorizonDays: 90, captureHorizonDays: 400, ageDays: 3,
          truncated: false, neonAvailable: true, outboundCaptured: true, outboundCaptureStart: '2026-07-10', tzLabel: 'CST', computeMs: 18,
          // AC-6: the Direct tab is admin-only (the server sends no source otherwise).
          directSource: ${JSON.stringify(role)} === 'admin' ? 'capture' : null, directCaptureStart: ${JSON.stringify(role)} === 'admin' ? '2026-07-01' : null,
          // EXC-2: the day is listed in full, and says the reports leave it out.
          exceptionDay: (req && req.date) === ${JSON.stringify(meta.excDate)} ? { date: ${JSON.stringify(meta.excDate)}, reason: '8x8 outage' } : undefined },
        day: { rung: 14, missed: 3, answered: 11, tttSec: 2640, attSec: 240, source: 'dqe' },
        counts: { inboundTotal: 3, answered: 1, missed: 1, rang: 1,
          outboundTotal: 2, outboundConnected: 1, talkSec: 540,
          inboundTalkSec: 240, outboundTalkSec: 300, agentHoldSec: 45, holdCalls: 1, transferredOn: 1,
          outboundAttempts: 4, outboundUnconnectedBrief: 0, outboundUnconnectedReal: 1, outboundUnconnectedUnknown: 0 },
        reconcile: { checked: true, exact: false,
          note: 'Per-call list shows 1 answered; the daily total says 11. '
            + 'Calls outside the work window are counted by one and not the other.' },
        inbound: [
          { callId: 'ic-1', callStart: '07:41:00', role: 'answered', ringSec: 6, talkSec: 240,
            entryQueue: 'A_Q_CSR', finalQueue: 'A_Q_CSR', disposition: 'answered',
            abandonStage: null, waitSeconds: 31, holdSeconds: 0, isInternal: false, numTransfers: 0,
            from: { kind: 'outside', insurer: 'Acme Health', line: 'Main CSR Line' } },   // Step 2 1b
          { callId: 'ic-2', callStart: '08:02:00', role: 'missed', ringSec: 22, talkSec: null,
            entryQueue: 'A_Q_CSR', finalQueue: 'A_Q_CSR', disposition: 'missed',
            abandonStage: null, waitSeconds: 44, holdSeconds: 0, isInternal: false, numTransfers: 1,
            from: { kind: 'outside', insurer: null, line: null } },
          { callId: 'ic-3', callStart: '09:15:00', role: 'rang', ringSec: 4, talkSec: null,
            entryQueue: 'A_Q_CSR', finalQueue: 'A_Q_Spanish', disposition: 'answered',
            abandonStage: null, waitSeconds: 12, holdSeconds: 0, isInternal: true, numTransfers: 2,
            from: { kind: 'staff', name: 'Bea Buddy', dept: 'Sales' } },
        ],
        outbound: [
          { callId: 'oc-1', callStart: '10:05:00', connected: true, talkSec: 300, ringSec: 8, attempts: 1,
            to: { kind: 'outside', insurer: null },
            callback: { time: '08:02:00', disposition: 'missed', inboundCallId: 'ic-2' } },
          { callId: 'oc-2', callStart: '11:20:00', connected: false, talkSec: 0, ringSec: 26, attempts: 3,
            to: { kind: 'staff', name: 'Cal Colleague', dept: 'CSR' }, callback: null },
          // P1 (owner 2026-11-13): a connected call that rang 0 s reads "instant".
          { callId: 'oc-3', callStart: '12:30:00', connected: true, talkSec: 382, ringSec: 0, attempts: 1,
            to: { kind: 'outside', insurer: null }, callback: null },
        ],
        missedRings: [],
        // AC-6 / ADT-2: the Direct tab's rows and summary, from the REAL
        // agentDayDirect_ (gen-payloads 'agentday-direct'). Admin-only.
        direct: ${JSON.stringify(role)} === 'admin' ? P['agentday-direct'].rows : [],
        directSummary: ${JSON.stringify(role)} === 'admin' ? P['agentday-direct'].summary : null,
      };
    },
    // Batch B: the inline agent panel's day strip -- every WEEKDAY in the
    // window is an active day, newest first, capped at 31 like the server, so
    // a 30-day harness window exercises the strip and a longer one the
    // "31 most recent of N" note.
    getAgentDayStrip: function (req) {
      const from = (req && req.from) || '2026-07-21', to = (req && req.to) || '2026-08-19';
      const days = [];
      const p = to.split('-').map(Number);
      const d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
      let n = 0;
      for (let guard = 0; guard < 800; guard++) {
        const iso = d.toISOString().slice(0, 10);
        if (iso < from) break;
        const wd = d.getUTCDay();
        if (wd !== 0 && wd !== 6) {
          days.push({ date: iso, rung: 12 + (n % 5), answered: 10 + (n % 4), missed: 2 + (n % 3),
            outbound: iso >= '2026-07-10' ? 3 + (n % 6) : null,
            outboundConnected: iso >= '2026-07-10' ? 2 + (n % 3) : null,
            outboundCaptured: iso >= '2026-07-10',
            // DDS-2: 1 answered + 0 missed on the newest day; the 3rd newest only
            // rang while busy; the 4th newest is a day the import missed.
            directAnswered: n === 3 ? null : n === 2 ? 0 : 1 + (n % 4), directMissed: n === 3 ? null : n === 2 ? 0 : n % 3,
            directBusy: n === 3 ? null : n % 5 === 0 || n === 2 ? 1 : 0,
            directAnsweredInt: n === 3 ? null : n === 2 ? 0 : 1, directMissedInt: n === 3 ? null : 0 });
          n++;
        }
        d.setUTCDate(d.getUTCDate() - 1);
      }
      return { meta: { agentName: (req && req.agentName) || 'Test Agent', department: 'CSR',
          unrostered: false, rosterHomes: ['CSR'], from: from, to: to, maxDays: 31,
          totalActiveDays: days.length, shown: Math.min(days.length, 31),
          directAvailable: true,
          outboundAvailable: true, outboundCaptureStart: '2026-07-10', computeMs: 12 },
        days: days.slice(0, 31) };
    },
    getCoachingWorklist: function (req) {
      return { available: true, rows: [
        { id: 'cf-1', department: 'CSR', agent_name: 'Test Agent',
          window_from: '2026-08-03', window_to: '2026-08-14',
          rate_pct: 21.4, team_rate_pct: 78.9, team_ratio_pct: 27.1, gap_pts: 57.5,
          missed: 44, rung: 56, answered: 12, times_flagged: 2, status: 'open',
          created_at: '2026-08-10 13:00:00', updated_at: '2026-08-17 13:00:00',
          closed_by: null, closed_at: null, note: null },
      ], meta: { status: (req && req.status) || 'open',
        lastRunAt: '2026-08-17T13:00:00.000Z',
        lastResult: 'ok 1 new, 1 continuing, 0 recovered-open (2026-08-03..2026-08-14) — emailed admins',
        enabled: true,
        thresholds: { windowWorkdays: 10, maxTeamRatio: 0.5, behindTeamPts: 5, minMissed: 20 },
        // Step 5b: per-dept gates (CSR has its own ratio + a manager's stricter points)
        managerLayerOn: true,
        deptGates: {
          CSR: { admin: { maxTeamRatioPct: 60, behindPts: 5, minMissed: 20 }, manager: { behindPts: 3 },
                 effective: { maxTeamRatioPct: 60, behindPts: 3, minMissed: 20 } },
          Sales: { admin: { maxTeamRatioPct: 50, behindPts: 5, minMissed: 20 }, manager: {},
                   effective: { maxTeamRatioPct: 50, behindPts: 5, minMissed: 20 } },
          // CO-1: a department on a flat answer-% gate.
          Power: { admin: { maxTeamRatioPct: 50, behindPts: 5, minMissed: 15, flatRatePct: 40 }, manager: {},
                   effective: { maxTeamRatioPct: 50, behindPts: 5, minMissed: 15, flatRatePct: 40 } },
        } } };
    },
    saveCoachingDeptRule: function (req) {
      if (req && req.maxTeamRatioPct !== '' && Number(req.maxTeamRatioPct) < 5) throw new Error('maxTeamRatioPct must be a number from 5 to 100.');
      const g = { maxTeamRatioPct: Number(req.maxTeamRatioPct) || 50, behindPts: Number(req.behindPts) || 5, minMissed: Number(req.minMissed) || 20 };
      if (req.mode === 'flat') g.flatRatePct = Number(req.flatRatePct);
      return { department: req && req.department, gates: { admin: g, manager: {}, effective: g } };
    },
    // CO-1: Save all -- one bad value (a points-behind over 50) saves nothing.
    saveCoachingDeptRules: function (req) {
      const rules = (req && req.rules) || [];
      rules.forEach(function (r) { if (Number(r.behindPts) > 50) throw new Error(r.department + ': behindPts must be a number from 0 to 50.'); });
      const gates = {};
      rules.forEach(function (r) {
        const g = { maxTeamRatioPct: Number(r.maxTeamRatioPct) || 50, behindPts: Number(r.behindPts) || 5, minMissed: Number(r.minMissed) || 20 };
        if (r.mode === 'flat') g.flatRatePct = Number(r.flatRatePct);
        gates[r.department] = { admin: g, manager: {}, effective: g };
      });
      return { saved: rules.map(function (r) { return r.department; }), gates: gates };
    },
    previewCoachingManagerEmail: function (req) {
      return { sentTo: 'admin@ums.com', department: req && req.department, flags: 1, window: { from: '2026-08-03', to: '2026-08-14' } };
    },
    sendOutboundReportEmail: function () { return { to: 'admin@example.com' }; },
    // CE-2: grouped by contact episode -- a pending one (still inside the
    // window) and a missed one with a late callback tag, so every chip renders.
    getOutboundUncalled: function (req) {
      return { meta: { from: (req && req.from) || '2026-07-21', to: (req && req.to) || '2026-08-19',
          department: (req && req.department) || null, companyView: !(req && req.department),
          available: true, truncated: false, scope: 'range', tzLabel: 'CST', callbackWindowDays: 3,
          lateHorizonDays: 14, episodes: 2, pending: 1, missed: 1 },
        episodes: [
          { firstIso: '2026-08-19', firstHms: '08:41:00', lastIso: '2026-08-19', status: 'pending', daysLeft: 2,
            attempts: [{ callDate: '2026-08-19', callId: 'oc-1' }], late: { calledBack: null, gotThrough: null } },
          { firstIso: '2026-08-11', firstHms: '07:02:00', lastIso: '2026-08-12', status: 'missed', daysLeft: null,
            attempts: [{ callDate: '2026-08-11', callId: 'oc-2' }, { callDate: '2026-08-12', callId: 'oc-3' }],
            late: { calledBack: { iso: '2026-08-17', hms: '09:00:00', daysAfter: 5, team: 'own', agent: 'Test Agent' },
                    gotThrough: null } },
        ],
        calls: [
          { callDate: '2026-08-19', callId: 'oc-1', cstStart: '10:41:00',
            entryQueue: 'A_Q_CSR', finalQueue: 'A_Q_CSR', abandonStage: 'queue',
            abandonedOnHold: false, waitSeconds: 95, holdSeconds: null, dialIn: 'Main CSR Line' },
          { callDate: '2026-08-12', callId: 'oc-3', cstStart: '11:15:00',
            entryQueue: 'A_Q_CSR', finalQueue: 'A_Q_CSR', abandonStage: 'queue',
            abandonedOnHold: false, waitSeconds: 40, holdSeconds: null, dialIn: null },
          { callDate: '2026-08-11', callId: 'oc-2', cstStart: '09:02:00',
            entryQueue: 'A_Q_CSR', finalQueue: 'A_Q_CSR', abandonStage: 'queue',
            abandonedOnHold: false, waitSeconds: 61, holdSeconds: null, dialIn: 'Main CSR Line' },
        ] };
    },
    // CE-3: Direct lines -- work + after-hours figures, and the repeat list.
    getOutboundDirectCallbacks: function (req) {
      const sum = function (eps, own, byPerson, other, got, pending, none, repeat, median) {
        const pct = function (n) { return eps ? Math.round(n / eps * 1000) / 10 : null; };
        return { episodes: eps, attempts: eps + repeat, repeatEpisodes: repeat,
          own: own, ownConnected: Math.max(0, own - 1), gotThrough: got, other: other, otherConnected: 0,
          pending: pending, none: none, ownPct: pct(own), ownConnectedPct: pct(Math.max(0, own - 1)),
          gotThroughPct: pct(got), otherPct: pct(other), pendingPct: pct(pending), nonePct: pct(none),
          medianCallbackSec: median, delayBuckets: { m15: 0, h1: 1, h4: 1, d1: 0, later: 0 },
          ownByPerson: byPerson, ownByTeam: own - byPerson,
          ownByPersonPct: pct(byPerson), ownByTeamPct: pct(own - byPerson) };
      };
      const from = (req && req.from) || '2026-07-21';
      const meta = { from: from, to: (req && req.to) || '2026-08-19',
          department: (req && req.department) || null, companyView: !(req && req.department),
          scopeDepts: (req && req.department) ? [req.department] : [], available: true,
          callbackWindowDays: 3, workWindowPst: { start: '06:30:00', end: '15:00:00' }, misdialSec: 8,
          cacheHit: false };
      // FO-2: the company view (the Overview) is served from the spreadsheet
      // copy, whose First Agent column starts after the window does.
      if (meta.companyView) {
        meta.fallbackSource = 'sheet'; meta.fallbackThrough = meta.to;
        const cov = new Date(from + 'T12:00:00Z'); cov.setUTCDate(cov.getUTCDate() + 3);
        meta.fallbackCoverageStart = cov.toISOString().slice(0, 10);   // 3 days into the window
      }
      // DL-R1: the after-hours time from the next work day's open, and the
      // department -> line-owner breakdown (most not called back first).
      const after = sum(10, 3, 2, 1, 0, 0, 6, 2, 50400);
      after.medianFromOpenSec = 2700;
      const fig = function (eps, none, byP, byT, other, got, pending) {
        return { episodes: eps, none: none, own: byP + byT, ownByPerson: byP, ownByTeam: byT,
          other: other, gotThrough: got, pending: pending };
      };
      // DL-R3: each row also carries its work-hours / after-hours figures.
      const row = function (name, eps, none, byP, byT, other, got, pending, extra, w, a) {
        return Object.assign({ name: name }, fig(eps, none, byP, byT, other, got, pending),
          w ? { work: fig.apply(null, w), after: fig.apply(null, a) } : {}, extra || {});
      };
      return { meta: meta,
        counts: { calls: 49, anonymous: 4, trackable: 42, missed: 38, abandoned: 11, voicemailBox: 6, unownedLines: 1, misdials: 3 },
        all: sum(30, 14, 9, 3, 2, 1, 10, 6, 5400),
        work: sum(20, 11, 7, 2, 2, 1, 4, 4, 3600),
        after: after,
        byDept: [
          Object.assign(row('Sales', 18, 7, 5, 3, 2, 1, 0, null, [11, 3, 4, 2, 1, 1, 0], [7, 4, 1, 1, 1, 0, 0]), { noTeam: false, people: [
            row('Sam Seller', 11, 5, 4, 1, 1, 0, 0, { voicemailBox: false }, [7, 2, 3, 1, 1, 0, 0], [4, 3, 1, 0, 0, 0, 0]),
            row('Sales Voicemails', 7, 2, 1, 2, 1, 1, 0, { voicemailBox: true }, [4, 1, 1, 1, 0, 1, 0], [3, 1, 0, 1, 1, 0, 0]),
          ] }),
          Object.assign(row('CSR', 12, 3, 4, 2, 1, 1, 1, null, [9, 1, 4, 2, 1, 1, 0], [3, 2, 0, 0, 0, 0, 1]), { noTeam: false, people: [
            row('Ann Agent', 12, 3, 4, 2, 1, 1, 1, { voicemailBox: false }, [9, 1, 4, 2, 1, 1, 0], [3, 2, 0, 0, 0, 0, 1]),
          ] }),
        ] };
    },
    getOutboundDirectRepeats: function (req) {
      return { meta: { from: (req && req.from) || '2026-07-21', to: (req && req.to) || '2026-08-19',
          department: (req && req.department) || null, companyView: !(req && req.department),
          available: true, truncated: false, tzLabel: 'CST', callbackWindowDays: 3, lateHorizonDays: 14,
          minAttempts: (req && Number(req.minAttempts) === 1) ? 1 : 2, owner: (req && req.owner) || null, episodes: 1 },
        episodes: [
          { firstIso: '2026-08-11', firstHms: '07:02:00', lastIso: '2026-08-12', team: 'Sales', lines: ['Sam Seller', 'Sales Voicemails'],
            voicemail: true,
            attempts: [
              { callDate: '2026-08-11', callId: 'dl-1', cstStart: '09:02:00', entryQueue: null, finalQueue: null,
                abandonStage: null, abandonedOnHold: false, waitSeconds: null, holdSeconds: null,
                dialIn: '+18005550123', disposition: 'missed', owner: 'Sam Seller', afterHours: false },
              { callDate: '2026-08-12', callId: 'dl-2', cstStart: '18:40:00', entryQueue: null, finalQueue: null,
                abandonStage: 'direct', abandonedOnHold: false, waitSeconds: null, holdSeconds: null,
                dialIn: null, disposition: 'abandoned', owner: 'Sales Voicemails', afterHours: true },
            ],
            late: { calledBack: { iso: '2026-08-19', hms: '09:00:00', daysAfter: 7, team: 'own', agent: 'Sam Seller' },
                    gotThrough: null } },
        ] };
    },
    // CE-2: the called-back list -- one own-team and one another-team episode.
    getOutboundCalledBack: function (req) {
      return { meta: { from: (req && req.from) || '2026-07-21', to: (req && req.to) || '2026-08-19',
          department: (req && req.department) || null, companyView: !(req && req.department),
          available: true, truncated: false, tzLabel: 'CST', callbackWindowDays: 3, own: 1, other: 1 },
        episodes: [
          { firstIso: '2026-08-18', firstHms: '08:00:00', attempts: 2,
            first: { callDate: '2026-08-18', callId: 'cb-1', cstStart: '10:00:00', entryQueue: 'A_Q_CSR',
              finalQueue: 'A_Q_CSR', abandonStage: 'queue', abandonedOnHold: false, waitSeconds: 50,
              holdSeconds: null, dialIn: 'Main CSR Line' },
            outcome: 'own', agent: 'Test Agent', team: 'CSR', delaySec: 1800, connected: true,
            dial: { callDate: '2026-08-18', callStart: '08:30:00', callId: 'OB-777' } },
          { firstIso: '2026-08-17', firstHms: '09:00:00', attempts: 1,
            first: { callDate: '2026-08-17', callId: 'cb-2', cstStart: '11:00:00', entryQueue: 'A_Q_CSR',
              finalQueue: 'A_Q_CSR', abandonStage: 'queue', abandonedOnHold: false, waitSeconds: 30,
              holdSeconds: null, dialIn: null },
            outcome: 'other', agent: 'Bill Payer', team: 'Billing', delaySec: 7200, connected: false,
            dial: { callDate: '2026-08-17', callStart: '11:00:00', callId: 'OB-778' } },
        ] };
    },
    updateCoachingFlagStatus: function (req) { return { id: req && req.id, status: req && req.action }; },
    getCoachingDeliveryStatus: function () {
      return { installed: true, enabled: true, lastRunAt: '2026-08-17T13:00:00.000Z',
        lastResult: 'ok 1 new, 1 continuing, 0 recovered-open (2026-08-03..2026-08-14) — emailed admins' };
    },
    installCoachingDeliveryTrigger: function () { return { installed: true, enabled: true, lastRunAt: null, lastResult: null }; },
    uninstallCoachingDeliveryTrigger: function () { return { installed: false, enabled: false, lastRunAt: null, lastResult: null }; },
    runCoachingDeliveryNow: function () {
      return { result: 'ok 0 new, 1 continuing, 0 recovered-open (2026-08-03..2026-08-14) — no email (nothing new) [manual]',
        newCount: 0, continuingCount: 1, recoveredCount: 0 };
    },
    // getInboundHeatmap intentionally UNMOCKED: Neon-backed; the panel must
    // hide silently on failure (that IS part of the audit).
    // Its CELL drill is mocked (R16h) -- it backs the heatmap cell list AND
    // the Insights day drill's wait-time lens, whose failure mode is an
    // in-panel error rather than the silent hide being audited above.
    getInboundHeatmapCell: function () { return P['heatmap-cell']; },
    // The per-call journey drill. Mocked so a driver can actually CLICK a
    // "↳ path" button: Step 3/4 added three client renderers (the origin
    // line, outboundJourneyHtml_, the not-entitled copy) that were unit-pinned
    // but had never executed in a browser -- the class that let the header
    // dept selector throw in production until a driver first clicked it.
    // Keyed off the request so ONE walk covers all three:
    //   kind='outbound'      -> the linked outbound call (outboundJourneyHtml_)
    //   callId ending '000'  -> a refusal (the not-entitled branch)
    //   otherwise            -> an INTERNAL record carrying an origin agent
    //                           and an OUTBOUND-kind related link
    getCallJourney: function (req) {
      req = req || {};
      if (String(req.kind || '') === 'outbound') {
        return { available: true, found: true, kind: 'outbound',
          // EXC-2: a call on the fixture's exception day carries the server's mark.
          exceptionDay: String(req.date || '') === ${JSON.stringify(meta.excDate)} ? { date: req.date, reason: '8x8 outage' } : undefined,
          call: {
          callDate: '2026-08-21', callStart: '07:14:29', callId: 'OB-777',
          agentName: 'Marie (Muskaan) Jindal', agentExt: '279',
          department: 'Field Operations (Market Activity)',
          connected: true, talkSeconds: 339, ringSeconds: 10, attempts: 1,
          journey: [{ t: '07:14:29', name: '(external number)', kind: 'answer', talk: 339 }],
        } };
      }
      if (/000$/.test(String(req.callId || ''))) {
        return { available: true, found: false, reason: 'not-entitled' };
      }
      // EXC-2: a call on the fixture's exception day carries the server's mark.
      if (String(req.date || '') === ${JSON.stringify(meta.excDate)}) {
        return { available: true, found: true, exceptionDay: { date: req.date, reason: '8x8 outage' }, call: {
          callDate: req.date, callStart: '07:41:00', callId: String(req.callId || 'IN-EXC'),
          disposition: 'answered', abandonStage: null, abandonedOnHold: false, holdSeconds: 0, waitSeconds: 31,
          entryQueue: 'A_Q_CSR', finalQueue: 'A_Q_CSR', isInternal: false, numQueues: 1, numTransfers: 0,
          journey: [{ t: '07:41:00', name: 'A_Q_CSR', kind: 'queue' }, { t: '07:41:31', name: 'Test Agent', kind: 'answer', talk: 240 }] } };
      }
      return { available: true, found: true, call: {
        callDate: '2026-08-21', callStart: '07:14:57', callId: String(req.callId || 'IN-1'),
        disposition: 'abandoned', abandonStage: 'queue', abandonedOnHold: false,
        holdSeconds: 0, waitSeconds: 309, entryQueue: 'A_Q_Spanish', finalQueue: 'A_Q_Spanish',
        isInternal: true, relatedCallId: 'OB-777', relatedCallKind: 'outbound',
        originAgent: 'Marie (Muskaan) Jindal',
        originDept: 'Field Operations (Market Activity)',
        numQueues: 1, numTransfers: 0, dialIn: null, insurer: null,
        journey: [{ t: '07:14:57', name: 'A_Q_Spanish', kind: 'queue', abandoned: true, secs: 309 }],
      } };
    },
    getDeptDayAbandons: function () { return P['dept-day-abandons']; },
    // Live-presence heartbeat: fires at load from script-1-core for every
    // role; fire-and-forget on the client, so the ack shape is all it needs.
    recordPresence: function () { return { ok: true }; },
  };
  // QSV-5 (see qsMixed above).
  [['getDepartmentSummary', 'summary'], ['getInsightsReport', 'report'], ['getIndividualReport', 'report']].forEach(function (pair) {
    var real = handlers[pair[0]];
    handlers[pair[0]] = function () { return qsMixed(real.apply(this, arguments), pair[1]); };
  });
  function makeRunner() {
    var ok = null, fail = null;
    var proxy;
    var runner = {
      withSuccessHandler: function (f) { ok = f; return proxy; },
      withFailureHandler: function (f) { fail = f; return proxy; },
      withUserObject: function () { return proxy; },
    };
    proxy = new Proxy(runner, {
      get: function (t, name) {
        if (name in t) return t[name];
        if (typeof name !== 'string') return undefined;
        return function () {
          var args = [].slice.call(arguments);
          window.__HARNESS__.calls.push({ fn: name, args: args });
          var h = handlers[name];
          // A driver can hold a reply back (window.__HARNESS__.delay[name] ms)
          // to look at the page while a call is in flight.
          var dl = (window.__HARNESS__.delay && window.__HARNESS__.delay[name]) || 0;
          setTimeout(function () {
            var fx = window.__HARNESS__.failOnce;
            if (fx && fx[name] > 0) {
              fx[name]--;
              fail && fail(new Error('harness: injected failure ' + name));
              return;
            }
            if (h) {
              // A fixture that THROWS mirrors a server throw: the failure
              // handler gets it (Step 5a's stricter-only refusal relies on it).
              var res;
              try { res = h.apply(null, args); } catch (fe) { fail && fail(fe); return; }
              try { ok && ok(res); } catch (e) { console.error('[harness ok-handler]', name, e); }
            }
            else {
              window.__HARNESS__.unmocked.push(name);
              console.warn('[harness] unmocked RPC: ' + name);
              fail && fail(new Error('harness: unmocked RPC ' + name));
            }
          }, dl + 60 + Math.random() * 120);   // realistic latency (+ a driver's hold)
        };
      },
    });
    return proxy;
  }
  window.google = {
    script: {
      run: makeRunner(),
      // A driver can boot the app on a deep link by setting
      // window.__HARNESS_HASH__ in an init script (e.g. '/report/outbound');
      // unset, every page boots on the default landing as before. ASYNC like
      // the real google.script.url.getLocation (it round-trips to the parent
      // frame), so the deep link lands AFTER boot's default page, as in
      // production -- a synchronous stub would let the default landing win.
      url: { getLocation: function (cb) {
        setTimeout(function () { cb({ hash: window.__HARNESS_HASH__ || '', parameter: {}, parameters: {} }); }, 0);
      } },
      // CL-23: a recording history stack. push/replace edit it like the
      // browser does; a driver walks it with __HARNESS__.historyBack() /
      // historyForward(), which call the app's change handler the way a
      // real Back / Forward (popstate) does.
      history: (function () {
        var H = window.__HARNESS__;
        H.history = { entries: [{ state: null, params: {}, hash: '' }], index: 0, pushes: 0, handler: null };
        function fire() {
          var e = H.history.entries[H.history.index];
          if (H.history.handler) H.history.handler({ state: e.state, location: { hash: e.hash, parameter: e.params || {}, parameters: {} } });
        }
        H.historyBack = function () { if (H.history.index > 0) { H.history.index--; fire(); return true; } return false; };
        H.historyForward = function () {
          if (H.history.index < H.history.entries.length - 1) { H.history.index++; fire(); return true; }
          return false;
        };
        H.historyHashes = function () { return H.history.entries.map(function (e) { return e.hash; }); };
        return {
          push: function (state, params, hash) {
            H.history.entries = H.history.entries.slice(0, H.history.index + 1);
            H.history.entries.push({ state: state, params: params, hash: hash || '' });
            H.history.index++;
            H.history.pushes++;
          },
          replace: function (state, params, hash) {
            H.history.entries[H.history.index] = { state: state, params: params, hash: hash || '' };
          },
          setChangeHandler: function (fn) { H.history.handler = fn; },
        };
      })(),
      host: { close: function () {}, setHeight: function () {}, setWidth: function () {}, origin: '' },
    },
  };
  Object.defineProperty(window.google.script, 'run', { get: function () { return makeRunner(); } });
})();
</script>`;

// --- substitutions -----------------------------------------------------------
html = html.replace("<?!= include_('styles') ?>", styles);
html = html.replace("<?!= include_('script') ?>", stub + '\n' + script);
html = html.replace('<?!= userJson ?>', JSON.stringify(user));
html = html.replace('<?!= dashboardUrlJson ?>', JSON.stringify('https://example.test/exec'));
html = html.replace('<?!= workWindowJson ?>', JSON.stringify(P['work-window']));
html = html.replace('<?!= companyHolidaysJson ?>', JSON.stringify([]));
// #81: the fixture's all-department exception days, as renderDashboard_ injects them.
html = html.replace('<?!= exceptionDaysJson ?>', JSON.stringify(((P['exception-init'] || {}).days || []).filter(function (d) { return d.active !== false && !(d.depts || []).length; }).map(function (d) { return d.date; })));
// MFC-11: the fixture's ONE-department exception days, { dept: [iso] }.
html = html.replace('<?!= exceptionDaysDeptJson ?>', JSON.stringify(((P['exception-init'] || {}).days || []).reduce(function (m, d) {
  if (d.active === false) return m;
  (d.depts || []).forEach(function (x) { (m[x] = m[x] || []).push(d.date); });
  return m;
}, {})));
html = html.replace('<?!= uiFlagsJson ?>', JSON.stringify([]));
// RP-1 (#99): nothing paused, except in the `paused` variant.
html = html.replace('<?!= reportPausesJson ?>', JSON.stringify(variant === 'paused'
  ? { keys: ['outbound', 'direct'], note: 'Moving to the new phone system.' }
  : { keys: [], note: '' }));
html = html.replace('<?!= answerTargetsJson ?>', JSON.stringify({ global: 80, band: 10 }));
// R23: the display-standards bundle (per-dept answer targets + amber bands,
// CSR transfer tiers, the abandon standard) -- mirrors getStandardsBundle_'s
// seed defaults so the three-tier tints render like production.
html = html.replace('<?!= standardsJson ?>', JSON.stringify({
  answer: { global: 80, band: 10, direct: null, inbound: null,
            // STH-6 (FO-261-26): in the `brief` variant CSR has no target of
            // its own, so the brief's "Default target" chip actually renders.
            depts: variant === 'brief' ? {} : { CSR: { target: 92, band: 2 } } },
  transfer: { deep: 25, light: 30, amber: 32 },
  abandon: 4,
}));
// Update notice: empty stamp (like a pre-E3 deployment) so the notice stays
// suppressed in the harness -- the recordPresence mock returns no stamp either.
html = html.replace('<?!= buildStampJson ?>', JSON.stringify(''));

// Local vendor copies (downloaded by the runner beforehand). Strip SRI (local).
html = html.replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/chart\.js[^"]*"[^>]*>/, '<script src="vendor/chart.umd.js">');
html = html.replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/chartjs-plugin-datalabels[^"]*"[^>]*>/, '<script src="vendor/datalabels.min.js">');
html = html.replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/html2canvas-pro[^"]*"[^>]*>/, '<script src="vendor/html2canvas-pro.min.js">');
// Fonts: keep the Google Fonts links (they fail closed to fallbacks offline).

const out = path.join(SITE, 'index-' + role + (variant ? '-' + variant : '') + '.html');
fs.writeFileSync(out, html);
console.log('built ' + out + ' (' + Math.round(html.length / 1024) + ' KB)');
