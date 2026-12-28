'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { dqeRow, dqeSheet, rosterGrid } = require('../harness/fixtures');

// The digest-Insights bridge: monthly cadence + the Format column +
// digestInsightsHtml_ (which reuses computeInsights_, hence the
// Insights/Performance files in the loader -- Apps Script flat scope).
const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'CompanyOverview.gs',
          'QCDReport.gs', 'DeptConfig.gs', 'Data.gs', 'NeonRead.gs',
          'InsightsReport.gs', 'Digest.gs',
          // Round-16: the digest renders through the shared EmailKit layer
          // (digestInsightsHtml_ -> insEmailReportRows_).
          'EmailKit.gs'],
});

const ROSTER = rosterGrid({ Alpha: ['Anna, 201', 'Ben, 202'] });

function install(rows, digestConfigRows) {
  h.state.props.SPREADSHEET_ID = 'fake';
  const sheets = {
    'DO NOT EDIT!': ROSTER,
    'DQE Historical Data': dqeSheet(rows || []),
  };
  if (digestConfigRows) {
    sheets['Digest Config'] = [
      ['Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format'],
    ].concat(digestConfigRows);
  }
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
  h.ctx.DQE_DATE_BOUNDS_MEMO_ = null; h.ctx.DQE_SHEET_ROWS_MEMO_ = null;   // R40: the whole family
  h.ctx.DQE_DATE_COL_MEMO_ = null; h.ctx.DQE_EXT_GRID_MEMO_ = null;
  h.state.cache.clear();
}

test('digest: monthly cadence + format normalization', function () {
  assert.equal(h.call('normalizeCadence_', 'monthly'), 'monthly');
  assert.equal(h.call('normalizeCadence_', ' Month '), 'monthly');
  assert.equal(h.call('normalizeCadence_', 'fortnightly'), '');
  assert.equal(h.call('normalizeFormat_', ''), 'summary');          // empty col F = legacy rows
  assert.equal(h.call('normalizeFormat_', 'summary'), 'summary');
  assert.equal(h.call('normalizeFormat_', 'Insights'), 'insights');
  assert.equal(h.call('normalizeFormat_', 'detail'), 'insights');
  assert.equal(h.call('normalizeFormat_', 'garbage'), 'summary');   // tolerant default
});

test('digest: monthly window = previous calendar month', function () {
  const w = h.call('digestWindowFor_', 'monthly', new Date(2026, 5, 15, 12));  // Jun 15
  assert.equal(w.fromIso, '2026-05-01');
  assert.equal(w.toIso,   '2026-05-31');
  // Year boundary: fired in January -> previous December.
  const y = h.call('digestWindowFor_', 'monthly', new Date(2026, 0, 1, 12));
  assert.equal(y.fromIso, '2025-12-01');
  assert.equal(y.toIso,   '2025-12-31');
});

test('digest: cadence-appropriate prior windows for the insights format', function () {
  // Daily: null -> computeInsights_'s INV-28 auto-adjacent (= previous day).
  assert.equal(h.call('digestInsightsPrior_', 'daily', '2026-03-10', '2026-03-10'), null);
  // Weekly: shift-7 (previous Mon-Fri), NOT the raw INV-28 Wed-Sun window.
  const wk = h.call('digestInsightsPrior_', 'weekly', '2026-03-09', '2026-03-13');
  assert.equal(wk.from, '2026-03-02');
  assert.equal(wk.to,   '2026-03-06');
  // Monthly: the previous calendar month (length may differ; that's fine).
  const mo = h.call('digestInsightsPrior_', 'monthly', '2026-05-01', '2026-05-31');
  assert.equal(mo.from, '2026-04-01');
  assert.equal(mo.to,   '2026-04-30');
});

test('digest: readDigestConfig_ parses Format (col F) with the legacy 5-col fallback', function () {
  install([], [
    ['mgr@x.com',  'Alpha', 'monthly', true, '', 'insights'],
    ['mgr2@x.com', 'Alpha', 'weekly',  true, ''],            // legacy row, no col F
  ]);
  const cfg = h.call('readDigestConfig_');
  assert.equal(cfg.length, 2);
  assert.equal(cfg[0].cadence, 'monthly');
  assert.equal(cfg[0].format,  'insights');
  assert.equal(cfg[1].cadence, 'weekly');
  assert.equal(cfg[1].format,  'summary');                    // empty F -> default
});

test('O-4: duplicate (email, dept) Digest Config rows are flagged first-row-wins', function () {
  install([], [
    ['mgr@x.com',  'Alpha', 'daily', true, 'first', ''],
    ['MGR@x.com',  'Alpha', 'daily', true, 'hand-edited duplicate', ''],
    ['mgr@x.com',  'Beta',  'daily', true, 'different dept -- NOT a duplicate', ''],
  ]);
  const cfg = h.call('readDigestConfig_');
  assert.equal(cfg.length, 3, 'duplicate stays visible for the modal');
  assert.equal(cfg[0].duplicateRow, undefined);
  assert.equal(cfg[1].duplicateRow, true, 'later copy flagged (email match is case-insensitive)');
  assert.equal(cfg[2].duplicateRow, undefined, 'same email + other dept is a distinct subscription');
});

test('digest: deep link primes the Insights report in the share-state format', function () {
  install([]);
  // Unset DASHBOARD_URL -> '' (caller falls back to the generic link path).
  delete h.state.props.DASHBOARD_URL;
  assert.equal(h.call('digestDeepLink_', 'Alpha', '2026-05-01', '2026-05-31', 'monthly'), '');

  h.state.props.DASHBOARD_URL = 'https://script.google.com/a/macros/x/exec#old';
  const link = h.call('digestDeepLink_', 'Alpha', '2026-05-01', '2026-05-31', 'monthly');
  // Existing fragment stripped; share-state route + params appended.
  assert.ok(link.indexOf('/exec#/report/insights?') !== -1, 'route present, old fragment stripped');
  // F16: the link names its dept, so a multi-dept recipient lands on it.
  assert.ok(link.indexOf('#/report/insights?dept=Alpha&') !== -1, 'dept param leads');
  assert.ok(h.call('digestDeepLink_', 'Eligibility MM&R', '2026-05-01', '2026-05-31', 'monthly')
    .indexOf('dept=Eligibility%20MM%26R&') !== -1, 'and is encoded');
  assert.ok(link.indexOf('from=2026-05-01') !== -1 && link.indexOf('to=2026-05-31') !== -1);
  assert.ok(link.indexOf('agents=' + encodeURIComponent('Anna|Ben')) !== -1, 'full roster selection');
  // MFC-6 (scan F46): no comparison in the link, on any cadence. The page has
  // ignored a link's mode / pfrom / pto since CA-2 and always compares against
  // the preceding period, so the monthly / weekly link promised a comparison
  // the page never showed.
  ['monthly', 'weekly', 'daily'].forEach(function (cadence) {
    const l = h.call('digestDeepLink_', 'Alpha', '2026-05-04', '2026-05-08', cadence);
    assert.ok(!/[?&](mode|pfrom|pto)=/.test(l), cadence + ': ' + l);
    assert.ok(l.indexOf('from=2026-05-04&to=2026-05-08') !== -1, cadence);
  });
  // The parameters the page DOES read are exactly the ones the link carries.
  const fs = require('node:fs'), path = require('node:path');
  const nav = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'script-4-nav.html'), 'utf8');
  assert.match(nav, /'\/report\/insights': shareDatesProvider_\(\s*(\/\/[^\n]*\n\s*)*\{ fields: \{ from: 'ins-from', to: 'ins-to' \},/);
  // The email body still compares against its own cadence window.
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('digestInsightsPrior_', 'monthly', '2026-05-01', '2026-05-31'))),
    { from: '2026-04-01', to: '2026-04-30' });
});

test('digest: insights-format body carries the rollup + per-agent deltas vs the prior month', function () {
  install([
    // Current window: May 2026.
    dqeRow({ date: '2026-05-12', agent: 'Anna', ext: '501', rung: 10, missed: 1, answered: 8, att: '0:03:00' }),
    dqeRow({ date: '2026-05-13', agent: 'Ben',  ext: '501', rung: 6,  missed: 2, answered: 4, att: '0:02:00' }),
    // Prior window: April 2026 (Anna only).
    dqeRow({ date: '2026-04-10', agent: 'Anna', ext: '501', rung: 4,  missed: 2, answered: 3, att: '0:04:00' }),
  ]);
  const html = h.call('digestInsightsHtml_', 'Alpha', '2026-05-01', '2026-05-31', 'monthly');
  // Round-16: the body renders through the shared EmailKit rows
  // (insEmailReportRows_) -- KPI tiles + the per-agent tally table.
  assert.ok(html.indexOf('% answered') !== -1, 'team KPI tiles present');
  assert.ok(html.indexOf('Answered vs missed') !== -1, 'per-agent tally table present');
  assert.ok(html.indexOf('width="5" style="background:#3d9476') !== -1, 'agent rows carry the volume tally');
  assert.ok(html.indexOf('Anna') !== -1 && html.indexOf('Ben') !== -1, 'both roster agents render');
  // Anna's rung went 4 -> 10 (+150%): an up-arrow delta should render.
  assert.ok(html.indexOf('&#9650;') !== -1, 'an up-delta arrow renders');
  // Prior label is the previous calendar month, not the INV-28 auto window.
  assert.ok(html.indexOf('Apr') !== -1, 'prior label names April');
});

test('F-6: daily digest window is the previous BUSINESS day (Monday covers Friday)', function () {
  // Monday Jun 22 2026 -> Friday Jun 19 (the documented "Monday's digest
  // covers Friday" contract; the old code anchored to the raw calendar
  // yesterday, which sent Friday's digest on SATURDAY and skipped Monday).
  const mon = h.call('digestWindowFor_', 'daily', new Date(2026, 5, 22, 8));
  assert.equal(mon.fromIso, '2026-06-19');
  assert.equal(mon.toIso, '2026-06-19');
  // Tuesday -> Monday (plain yesterday).
  const tue = h.call('digestWindowFor_', 'daily', new Date(2026, 5, 23, 8));
  assert.equal(tue.fromIso, '2026-06-22');
  // Weekend manual run / preview -> the preceding Friday.
  const sat = h.call('digestWindowFor_', 'daily', new Date(2026, 5, 20, 8));
  assert.equal(sat.fromIso, '2026-06-19');
  const sun = h.call('digestWindowFor_', 'daily', new Date(2026, 5, 21, 8));
  assert.equal(sun.fromIso, '2026-06-19');
});

test('S5: daily digest window walks back over company holidays too', function () {
  try {
    // Mon Jul 6 2026 is a company holiday: Tuesday's digest covers the
    // preceding Friday (Jul 3), not the data-less holiday Monday.
    h.state.props.COMPANY_HOLIDAYS = '2026-07-06';
    h.ctx.COMPANY_HOLIDAYS_MEMO_ = null;
    const tue = h.call('digestWindowFor_', 'daily', new Date(2026, 6, 7, 8));
    assert.equal(tue.fromIso, '2026-07-03');
    assert.equal(tue.toIso, '2026-07-03');
  } finally {
    delete h.state.props.COMPANY_HOLIDAYS;
    h.ctx.COMPANY_HOLIDAYS_MEMO_ = null;
  }
});
