'use strict';

// BRF-1 (owner 2026-12-11, Operator State #100): the Insights ranked brief
// (the UX-2 accordion) was an ADMIN trial; INSIGHTS_BRIEF_MANAGERS releases it
// to managers, and an admin's View-as then previews it. Off (unset) keeps the
// trial exactly as it was, so the deploy changes nothing until an admin ticks
// "Released to managers" on the Health page. Presentation only: the Insights
// payload is the same for every role. The four client gates move together --
// the brief's on-switch, the container, the headline banner's hide rule, and
// the trend-point shading -- and drive-brief-release.js renders the released
// manager site.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const src = function (f) { return fs.readFileSync(path.join(DASH, f), 'utf8'); };
const S8 = src('script-8-insights.html');

function extractFn(text, name) {
  const start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' is missing');
  let depth = 0, i = text.indexOf('{', start);
  for (; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) break; }
  return text.slice(start, i + 1);
}
const lift = function (name) {
  // eslint-disable-next-line no-new-func
  return new Function('return (' + extractFn(S8, name) + ');')();
};

const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'SystemHealth.gs'] });
function install(props) {
  h.state.userEmail = 'admin@x.com';
  h.state.props = Object.assign({ ADMIN_EMAILS: 'admin@x.com', SPREADSHEET_ID: 'fake' }, props || {});
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 101'] }),
      'Access Control': [['Email', 'Department', 'Notes'], ['manager@x.com', 'CSR', '']],
    },
  });
  if (h.state.cache && h.state.cache.clear) h.state.cache.clear();
}

test('BRF-1: who sees the brief -- admins always; managers and View-as only once released', function () {
  const shown = lift('insBriefShownFor_');
  assert.equal(shown('admin', false, false), true, 'the admin trial is unchanged while it is off');
  assert.equal(shown('admin', true, false), false, 'View-as previews a manager: no brief while it is off');
  assert.equal(shown('manager', false, false), false);
  assert.equal(shown('manager', false, true), true, 'released: managers get it');
  assert.equal(shown('admin', true, true), true, 'and View-as previews it');
  assert.equal(shown('admin', false, true), true);
  ['agent', 'none', undefined].forEach(function (r) { assert.equal(shown(r, false, true), false, String(r) + ' never'); });
  assert.match(extractFn(S8, 'insBriefActive_'),
    /insBriefShownFor_\(USER\.role, document\.body\.getAttribute\('data-view-as'\) === 'manager', !!USER\.briefManagers\)/);
});

test('BRF-1: the switch reader fails closed, and only "true" releases it', function () {
  install();
  assert.equal(h.call('insightsBriefManagersEnabled_'), false, 'unset: admin-only');
  install({ INSIGHTS_BRIEF_MANAGERS: 'yes' });
  assert.equal(h.call('insightsBriefManagersEnabled_'), false);
  install({ INSIGHTS_BRIEF_MANAGERS: 'true' });
  assert.equal(h.call('insightsBriefManagersEnabled_'), true);
});

test('BRF-1: the Health page switch is admin-only and off deletes the property', function () {
  install();
  h.state.userEmail = 'manager@x.com';
  assert.throws(function () { h.call('saveInsightsBriefRelease', { enabled: true }); }, /admin/i);
  assert.throws(function () { h.call('getInsightsBriefRelease'); }, /admin/i);
  assert.equal(h.state.props.INSIGHTS_BRIEF_MANAGERS, undefined);
  h.state.userEmail = 'admin@x.com';
  assert.equal(JSON.stringify(h.call('saveInsightsBriefRelease', { enabled: 'true' })), '{"enabled":false}',
    'only a real true releases it');
  assert.equal(JSON.stringify(h.call('saveInsightsBriefRelease', { enabled: true })), '{"enabled":true}');
  assert.equal(h.state.props.INSIGHTS_BRIEF_MANAGERS, 'true');
  assert.equal(JSON.stringify(h.call('getInsightsBriefRelease')), '{"enabled":true}');
  h.call('saveInsightsBriefRelease', { enabled: false });
  assert.equal(h.state.props.INSIGHTS_BRIEF_MANAGERS, undefined);
  assert.match(extractFn(src('SystemHealth.gs'), 'saveInsightsBriefRelease'), /lock\.waitLock\(/);
});

test('BRF-1: the envelope carries the switch to admins and managers (View-as needs it)', function () {
  const code = src('Code.gs');
  assert.match(code, /briefManagers: \(user\.role === 'admin' \|\| user\.role === 'manager'\)\s*&& typeof insightsBriefManagersEnabled_ === 'function' && insightsBriefManagersEnabled_\(\),/);
  assert.match(src('Config.gs'), /INSIGHTS_BRIEF_MANAGERS: 'operator',/, 'registered operator config');
});

test('BRF-1: the four client gates follow the switch, not the role', function () {
  const html = src('dashboard.html');
  // 1. the container: no data-admin-only (it would hide a released manager's brief in View-as and never reveal it)
  assert.match(html, /<div id="ins-brief" class="ins-brief" style="display:none;"/);
  // 2. the on-switch: insBriefActive_ (above). 3. the headline banner hides whenever the brief shows, for anyone.
  const css = src('styles.html');
  assert.match(css, /\n  #insights-results\.ins-has-brief #ins-headline \{ display: none !important; \}/);
  assert.ok(!/body:not\(\[data-view-as="manager"\]\) #insights-results\.ins-has-brief/.test(css), 'no View-as guard left');
  const r = extractFn(S8, 'insRenderBrief_');
  // MFC-5: the not-shown branch calls insBriefHide_, which takes the class off.
  assert.match(r, /if \(!insBriefActive_\(\) \|\| !data \|\| !data\.teamStats\) \{\s*insBriefHide_\(\);/);
  assert.match(extractFn(S8, 'insBriefHide_'), /res\.classList\.remove\('ins-has-brief'\)/,
    'the class comes off whenever the brief is not shown');
  // 4. the trend-point shading marks what the brief's Team row quotes.
  assert.match(S8, /if \(metric === 'pct' && !daily && insBriefActive_\(\)\) \{/);
  assert.ok(!/metric === 'pct' && !daily && USER\.role === 'admin'/.test(S8));
  // The Health page section, loaded with the others.
  assert.match(html, /id="health-release-section"[\s\S]{0,800}id="health-release-brief"/);
  const hp = src('script-9-inbound-direct.html');
  assert.match(hp, /healthLoadRelease_\(\);\s*\/\/ BRF-1/);
  assert.match(hp, /\.saveInsightsBriefRelease\(\{ enabled: on \}\)/);
});

test('BRF-1: the "Default target" chip points a manager at an admin, not at an admin screen', function () {
  const title = lift('insBriefTargetNoteTitle_');
  assert.match(title(true), /Set one in Alerts, Answer targets\.$/);
  assert.match(title(false), /An admin can set one for it\.$/);
  assert.ok(!/Alerts/.test(title(false)));
  assert.match(extractFn(S8, 'insRenderBrief_'), /escapeHtml\(insBriefTargetNoteTitle_\(isAdminView_\(\)\)\)/);
});
