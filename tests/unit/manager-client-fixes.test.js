'use strict';

// Cycle 262 Batch 5 -- the manager-facing client fixes (MFC-1..11; scan F40,
// F7, F41, F9, F10, F46, F43, F42, F23, F60 and FO-261-4). Each was a control
// that said one thing and did another, or a failure that showed nothing:
//
//   MFC-1  the Escalations "Mark resolved" checkbox nothing read (removed)
//   MFC-2  a form row marked `hidden` that was drawn anyway
//   MFC-3  a failed row action whose message sat inside a folded block
//   MFC-4  "Open report" opening the admin's modal for a manager, wrong dept
//   MFC-5  a failed Insights run leaving another department's brief up
//   MFC-6  the digest link's comparison the page ignores (digest-insights.test.js)
//   MFC-7  the Insights region with no toggle while the brief shows
//   MFC-8  the admin's own session not following a Health save
//   MFC-9  the re-send console erasing its result; a manual send unrecorded
//   MFC-10 the Overview snapshot painted whatever its build, age or shape
//   MFC-11 the IR comparison preview blind to one-department exception days
//
// The client functions are lifted out of their fragment and run against
// fakes; the rendered halves are in the ui-harness drivers.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid, dqeSheet } = require('../harness/fixtures');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const src = function (f) { return fs.readFileSync(path.join(DASH, f), 'utf8'); };
const S1 = src('script-1-core.html'), S2 = src('script-2-chrome.html'), S3 = src('script-3-overview.html');
const S5 = src('script-5-dept.html'), S6 = src('script-6-ir.html'), S7 = src('script-7-admin.html');
const S8 = src('script-8-insights.html'), S9 = src('script-9-inbound-direct.html'), S10 = src('script-10-escalations.html');
const CSS = src('styles.html'), HTML = src('dashboard.html');

function extractFn(text, name) {
  const start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' is missing');
  let depth = 0, i = text.indexOf('{', start);
  for (; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) break; }
  return text.slice(start, i + 1);
}
/** Lift `names` out of `text` into one scope whose free variables are `env`'s keys. */
function lift(text, names, env) {
  const keys = Object.keys(env || {});
  const body = names.map(function (n) { return extractFn(text, n); }).join('\n')
    + '\nreturn { ' + names.map(function (n) { return n + ': ' + n; }).join(', ') + ' };';
  // eslint-disable-next-line no-new-func
  return new Function(keys.join(','), body).apply(null, keys.map(function (k) { return env[k]; }));
}
const J = function (x) { return JSON.parse(JSON.stringify(x)); };

// A minimal element: enough for the functions under test.
function el(tag, o) {
  o = o || {};
  const cls = (o.cls || '').split(' ').filter(Boolean);
  const node = {
    nodeType: 1, tagName: tag.toUpperCase(), open: !!o.open, textContent: o.text || '', value: o.value || '',
    style: { display: o.display === undefined ? '' : o.display }, parentNode: null, children: [],
    classList: { contains: function (c) { return cls.indexOf(c) !== -1; } },
    attrs: Object.assign({}, o.attrs),
    getAttribute: function (k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    setAttribute: function (k, v) { this.attrs[k] = String(v); },
    removeAttribute: function (k) { delete this.attrs[k]; },
    clicks: 0, click: function () { this.clicks++; if (o.onclick) o.onclick(); },
    scrolled: 0, scrollIntoView: function () { this.scrolled++; },
    closest: function () { return null; },
  };
  (o.kids || []).forEach(function (k) { k.parentNode = node; node.children.push(k); });
  return node;
}

// ── MFC-1 (F40): the "Mark resolved" checkbox ────────────────────────────

test('MFC-1: the inert "Mark resolved" checkbox is gone, and the button says what it does', function () {
  assert.ok(!/esc-resolved-box|esc-resolved-check/.test(S10 + CSS + HTML), 'no checkbox, no style for it');
  assert.ok(!/tick Mark resolved/.test(S10), 'the tooltip no longer tells the manager to tick a box');
  assert.match(S10, /class="btn esc-resolve-save" type="button" data-id="' \+ idAttr \+ '" disabled title="Save what was done and close the escalation\. To add a note without closing it, use Save comment only">Save resolution<\/button>/);
  assert.match(S10, /class="btn btn-ghost esc-comment-save"[^>]*title="Add a progress note without resolving the escalation">Save comment only<\/button>/,
    'the note that leaves it open is still there');
  // Save follows the note, as before.
  const save = el('button'); save.disabled = true;
  const fn = lift(S10, ['escOnListInput_'], {
    document: { querySelector: function (q) { return /esc-resolve-save/.test(q) ? save : null; } },
    escCssId_: function (x) { return x; },
  }).escOnListInput_;
  const text = el('textarea', { cls: 'esc-resolve-text', attrs: { 'data-id': '7' } });
  text.value = 'Called the patient back'; fn({ target: text });
  assert.equal(save.disabled, false);
  text.value = '   '; fn({ target: text });
  assert.equal(save.disabled, true, 'no note, no close (the server requires one too)');
});

// ── MFC-2 (F7): a hidden form row ────────────────────────────────────────

test('MFC-2: a form row marked hidden is not drawn -- the rule beats the row\'s own display', function () {
  const grid = CSS.indexOf('\n  .ir-row {\n    display: grid;');
  const hide = CSS.indexOf('\n  .ir-row[hidden] { display: none; }');
  assert.ok(grid !== -1 && hide > grid, 'the hide rule exists and comes after the grid rule');
  // The row it exists for: Insights\' "Compare against" (CA-2), still marked hidden.
  const at = HTML.indexOf('<label for="ins-compare-mode">');
  const row = HTML.lastIndexOf('<div class="ir-row"', at);
  assert.match(HTML.slice(row, row + 40), /^<div class="ir-row" hidden>/);
  // (drive-insights-fallback checks the drawn page: the control takes no space.)
});

// ── MFC-3 (F41): a row action's failure message ──────────────────────────

function escWorld(build) {
  const parts = build();
  const fns = lift(S10, ['escRowErrorHidden_', 'escRowError_'], {
    document: { querySelector: function (q) {
      if (q.indexOf('.esc-row-error') === 0) return parts.row || null;
      if (q.indexOf('.esc-card-error') === 0) return parts.card || null;
      return null;
    } },
    escCssId_: function (x) { return x; },
  });
  return Object.assign({ say: function (m) { fns.escRowError_('7', m); } }, parts, fns);
}
const shown = function (n) { return n && n.style.display !== 'none' && n.textContent ? n.textContent : null; };

test('MFC-3: a message for a row whose own status line is folded away shows on the card', function () {
  // A worklist card: the status span sits inside the folded "Resolve / comment" block.
  let w = escWorld(function () {
    const row = el('span', { cls: 'esc-row-error', display: 'none' });
    const card = el('div', { cls: 'esc-card-error', display: 'none' });
    const disc = el('details', { cls: 'esc-resolve-disc', open: false, kids: [el('div', { cls: 'esc-resolve', kids: [el('div', { kids: [row] })] })] });
    el('div', { cls: 'esc-card', kids: [card, disc] });
    return { row: row, card: card, disc: disc };
  });
  w.say('Start failed: Neon is unreachable.');
  assert.equal(shown(w.card), 'Start failed: Neon is unreachable.', 'on the card, where it can be seen');
  assert.equal(shown(w.row), null);
  // With the block open (the manager is typing a resolution) the message stays beside the form.
  w.disc.open = true;
  w.say('Enter a resolution note before marking resolved.');
  assert.equal(shown(w.row), 'Enter a resolution note before marking resolved.');
  assert.equal(shown(w.card), null, 'and the earlier card message is cleared, never left stale');
  // Clearing clears both.
  w.disc.open = false; w.say('x'); w.say('');
  assert.equal(shown(w.row), null); assert.equal(shown(w.card), null);
});

test('MFC-3: a resolved card (hidden reopen form) and a card with no status line also show the message', function () {
  let w = escWorld(function () {
    const row = el('span', { cls: 'esc-row-error', display: 'none' });
    const card = el('div', { cls: 'esc-card-error', display: 'none' });
    el('div', { cls: 'esc-card', kids: [card, el('div', { cls: 'esc-reopen-wrap', kids: [el('div', { cls: 'esc-reopen', display: 'none', kids: [el('div', { kids: [row] })] })] })] });
    return { row: row, card: card };
  });
  w.say('Delete failed.');
  assert.equal(shown(w.card), 'Delete failed.');
  w = escWorld(function () { const card = el('div', { cls: 'esc-card-error', display: 'none' }); el('div', { cls: 'esc-card', kids: [card] }); return { card: card }; });
  w.say('Restore failed: not found.');
  assert.equal(shown(w.card), 'Restore failed: not found.', 'a removed copy has no status span at all');
  // A hidden block OUTSIDE the card is not this helper\'s business (the walk stops at the card).
  w = escWorld(function () {
    const row = el('span', { cls: 'esc-row-error', display: 'none' });
    const card = el('div', { cls: 'esc-card-error', display: 'none' });
    el('div', { display: 'none', kids: [el('div', { cls: 'esc-card', kids: [card, el('div', { kids: [row] })] })] });
    return { row: row, card: card };
  });
  w.say('m');
  assert.equal(shown(w.row), 'm');
  // Every card carries the line, outside the resolve block and ahead of it.
  assert.match(S10, /body \+= '<div class="status status-error esc-card-error" role="alert" data-id="' \+ idAttr \+ '" style="display:none;"><\/div>';\n    body \+= resolveTail;/);
});

// ── MFC-4 (F9): "Open the Direct Calls report" ───────────────────────────

function tdcWorld(o) {
  const calls = { dir: [], run: 0 };
  const sel = el('select'); sel.options = o.options || [];
  Object.defineProperty(sel, 'value', { get: function () { return this._v; },
    set: function (v) { if (sel.options.indexOf(v) !== -1) this._v = v; }, configurable: true });
  sel._v = sel.options[0] || '';
  const tbody = el('tbody'); const table = el('table', { kids: [tbody] });
  tbody.closest = function (q) { return q === 'table' ? table : null; };
  const nodes = {
    'direct-call-report-btn': el('button'), 'direct-call-from': el('input'), 'direct-call-to': el('input'),
    'direct-call-preset': el('select'), 'direct-call-dept': sel, 'agents-dc-tbody': tbody, 'tdc-open-report': el('button'),
  };
  nodes['tdc-open-report'].textContent = 'Open the Direct Calls report \u2197';
  const fns = lift(S5, ['tdcOpensModal_', 'tdcOpenLabelSync_', 'tdcOpenReport_'], {
    TDC_OPEN_LABEL_: { modal: 'Open the Direct Calls report \u2197', table: 'Show in the agent table' },
    isAdminView_: function () { return !!o.adminView; },
    tdcKey_: function () { return o.key === undefined ? 'PAP|2026-12-01|2026-12-18' : o.key; },
    obSetDir_: function (d) { calls.dir.push(d); },
    runDirectCallReport: function () { calls.run++; },
    $: function (id) { return nodes[id] || null; },
  });
  return Object.assign({ calls: calls, nodes: nodes, table: table }, fns);
}

test('MFC-4: a manager (and an admin inside View-as) is taken to the Direct view of the agent table, never the admin modal', function () {
  const w = tdcWorld({ adminView: false, options: ['Sales'] });   // the modal would have been locked to the landing dept
  w.tdcOpenReport_();
  assert.deepEqual(w.calls.dir, ['direct'], 'the page\'s own Direct view: this department, these dates');
  assert.equal(w.table.scrolled, 1, 'brought into view');
  assert.equal(w.nodes['direct-call-report-btn'].clicks, 0, 'the admin-only menu item is not clicked');
  assert.equal(w.calls.run, 0);
  w.tdcOpenLabelSync_();
  assert.equal(w.nodes['tdc-open-report'].textContent, 'Show in the agent table', 'and the button says where it goes');
});

test('MFC-4: an admin still gets the report modal, on this page\'s department and dates -- or no run at all', function () {
  let w = tdcWorld({ adminView: true, options: ['', 'CSR', 'Sales', 'PAP'] });
  w.tdcOpenReport_();
  assert.equal(w.nodes['direct-call-report-btn'].clicks, 1);
  assert.equal(w.nodes['direct-call-from'].value, '2026-12-01');
  assert.equal(w.nodes['direct-call-to'].value, '2026-12-18');
  assert.equal(w.nodes['direct-call-dept'].value, 'PAP');
  assert.equal(w.calls.run, 1);
  assert.deepEqual(w.calls.dir, []);
  w.tdcOpenLabelSync_();
  assert.equal(w.nodes['tdc-open-report'].textContent, 'Open the Direct Calls report \u2197');
  // The select cannot hold this department: the report is not run for another one.
  w = tdcWorld({ adminView: true, options: ['', 'CSR'] });
  w.tdcOpenReport_();
  assert.equal(w.calls.run, 0, 'never another department\'s report under this panel\'s dates');
  // No window yet: nothing happens for anyone.
  w = tdcWorld({ adminView: false, key: null });
  w.tdcOpenReport_();
  assert.deepEqual(w.calls.dir, []);
  // The label follows every render of the panel.
  assert.match(extractFn(S5, 'tdcSync_'), /if \(!el \|\| !tdcActive_\(\)\) return;\s*tdcOpenLabelSync_\(\);/);
});

// ── MFC-5 (F10): a failed Insights run ───────────────────────────────────

test('MFC-5: a failed run with nothing saved to fall back on takes the brief off the page', function () {
  const log = [];
  const box = el('div', { attrs: { 'data-brief-dept': 'Sales' } }); box.innerHTML = '<p>Sales is behind</p>';
  const res = el('div'); res.classList.remove = function (c) { log.push('res-' + c); };
  const scopeHome = { insTrendScope: 'team' };
  const fns = lift(S8, ['insBriefHide_', 'insBriefDrop_'], {
    $: function (id) { return id === 'ins-brief' ? box : id === 'insights-results' ? res : null; },
    dsFrostHide_: function () { log.push('unfrost'); },
    insBriefUnmountAll_: function () { log.push('unmount'); },
    insBriefRestoreFolds_: function () { log.push('folds'); },
    insBriefRegionSync_: function (on) { log.push('region:' + on); },
    insTrendScopePref_: 'agents',
    insTrendScope: scopeHome.insTrendScope,   // assigned by the hide: a parameter gives it a home
  });
  fns.insBriefDrop_();
  assert.equal(box.innerHTML, '', 'no findings left on screen');
  assert.equal(box.style.display, 'none');
  assert.equal(box.getAttribute('data-brief-dept'), null);
  assert.deepEqual(log, ['unfrost', 'unmount', 'folds', 'res-ins-has-brief', 'region:false'],
    'sections go home first, then the folds, the headline rule and the region header come back');
});

test('MFC-5: both failure paths drop the brief -- after the last-good fallback, before the form shows', function () {
  const at = S8.indexOf("reportClientIssue_('load-failure', 'Insights load failed: '");
  const handler = S8.slice(at, S8.indexOf('.getInsightsReport(excReq_(req));', at));
  const fb = handler.indexOf("if (reportFailFallback_('ins', __sig, __insRepaint, 'ins-results-status')) return;");
  const drop = handler.indexOf('insBriefDrop_();');
  const form = handler.indexOf('insShowForm();');
  assert.ok(fb !== -1 && drop > fb && form > drop, 'a repaint of THIS request\'s saved report keeps its own brief; otherwise it goes');
  // The roster load failing cancels the pending run: same rule.
  assert.match(S8, /insAutoRunPending_ = false;\s*insBriefDrop_\(\);[^\n]*\n\s*insShowForm\(\);/);
  // The render\'s nothing-to-show branch and the drop share one hide.
  assert.match(extractFn(S8, 'insRenderBrief_'), /if \(!insBriefActive_\(\) \|\| !data \|\| !data\.teamStats\) \{\s*insBriefHide_\(\);\s*return;\s*\}/);
});

// ── MFC-7 (F43): the region toggle while the brief shows ─────────────────

test('MFC-7: the Insights region keeps its toggle while it is folded, brief or not', function () {
  assert.match(CSS, /\n  \.ins-region--brief\[open\] > \.ins-region-summary,\n/);
  assert.ok(!/\.ins-region--brief > \.ins-region-summary/.test(CSS), 'no rule hides the toggle of a folded region');
  assert.match(HTML, /<details id="dept-insights-region" class="ins-region" open>\s*(<!--[\s\S]*?-->\s*)?<summary class="ins-region-summary">/);
});

// ── MFC-8 (F42): the admin's session after a Health save ─────────────────

test('MFC-8: a saved pause or brief release reaches the admin\'s own session, so View-as shows it', function () {
  const win = { __REPORTS_PAUSED__: { keys: [], note: '' } };
  const USER = { role: 'admin', briefManagers: false };
  const flag = lift(S9, ['healthSessionFlag_'], { window: win, USER: USER }).healthSessionFlag_;
  let viewAs = true;
  const paused = lift(S2, ['reportPaused_'], { window: win, isAdminView_: function () { return !viewAs; } }).reportPaused_;
  assert.equal(paused('outbound'), false);
  flag('paused', { keys: ['outbound'], note: 'Back Friday.' });
  assert.deepEqual(win.__REPORTS_PAUSED__, { keys: ['outbound'], note: 'Back Friday.' });
  assert.equal(paused('outbound'), true, 'the View-as preview is paused at once');
  assert.equal(paused('direct'), false);
  viewAs = false;
  assert.equal(paused('outbound'), false, 'the admin\'s own view never is');
  flag('paused', { keys: [], note: '' });
  viewAs = true;
  assert.equal(paused('outbound'), false, 'and an un-pause is followed too');
  flag('brief', true);
  assert.equal(USER.briefManagers, true);
  flag('brief', false);
  assert.equal(USER.briefManagers, false);
  flag('paused', null);
  assert.deepEqual(win.__REPORTS_PAUSED__, { keys: [], note: '' }, 'a malformed reply pauses nothing');
  // Both save handlers call it with what the SERVER stored (never the ticked boxes).
  assert.match(S9, /healthSessionFlag_\('paused', resp\);/);
  assert.match(S9, /const en = !!\(resp && resp\.enabled\);[\s\S]{0,160}healthSessionFlag_\('brief', en\);/);
});

// ── MFC-9 (F23): the re-send console ─────────────────────────────────────

function resendWorld() {
  const status = [];
  let pending = null;
  const run = {
    withSuccessHandler: function (f) { pending = { ok: f }; return run; },
    withFailureHandler: function (f) { pending.fail = f; return run; },
    getSendRecoveryInit: function () { /* answered by the test */ },
  };
  const fn = lift(S7, ['alResendLoad_'], {
    alResendStatus_: function (kind, text) { status.push([kind, text]); },
    alResendRender_: function () {},
    google: { script: { run: run } },
  }).alResendLoad_;
  return { load: fn, status: status, answer: function (ok, v) { ok ? pending.ok(v) : pending.fail(v); } };
}

test('MFC-9: the result of a re-send stays on screen through the reload that follows it', function () {
  let w = resendWorld();
  w.load('Sent the 2026-12-23 report to 14 subscriber(s).');
  w.answer(true, {});
  assert.deepEqual(w.status, [['', 'Sent the 2026-12-23 report to 14 subscriber(s).'], ['', 'Sent the 2026-12-23 report to 14 subscriber(s).']],
    'shown at once, and still shown once the table has reloaded (it was blanked)');
  // The reload failing does not lose the result either.
  w = resendWorld();
  w.load('Done.');
  w.answer(false, new Error('timeout'));
  assert.deepEqual(w.status[1], ['error', 'Done. The table below could not be refreshed: timeout']);
  // A plain "Check" (the button passes its click event) behaves as before.
  w = resendWorld();
  w.load({ type: 'click' });
  w.answer(true, {});
  assert.deepEqual(w.status, [['', 'Checking…'], ['', '']]);
  w = resendWorld();
  w.load();
  w.answer(false, new Error('down'));
  assert.deepEqual(w.status[1], ['error', 'Could not check: down']);
  // Both send paths hand their result to the reload instead of writing it and reloading over it.
  assert.match(S7, /\.withSuccessHandler\(function \(out\) \{ alResendLoad_\(\(out && out\.message\) \|\| 'Done\.'\); \}\)/);
  assert.match(S7, /alResendLoad_\(r && r\.noRecipients \? 'Nobody subscribes to the queue report\.'/);
  assert.equal((S7.match(/alResendLoad_\(\);/g) || []).length, 0, 'no bare reload after a send is left');
});

// ── MFC-10 (F60): the Overview's saved snapshot ──────────────────────────

test('MFC-10: a snapshot is painted only when this build wrote it, within a week', function () {
  const DAY = 24 * 3600 * 1000, NOW = Date.UTC(2026, 11, 24, 15);
  const usable = lift(S3, ['ovCacheUsable_'], { OV_CACHE_MAX_AGE_MS_: 7 * DAY }).ovCacheUsable_;
  const data = { depts: [{ name: 'CSR' }] };
  assert.equal(usable({ data: data, at: NOW - DAY, build: 'b7' }, 'b7', NOW), data);
  assert.equal(usable({ data: data, at: NOW - DAY, build: 'b6' }, 'b7', NOW), null, 'written by another deploy');
  assert.equal(usable({ data: data, at: NOW - DAY }, 'b7', NOW), null, 'written before snapshots carried a build');
  assert.equal(usable({ data: data, at: NOW - DAY }, '', NOW), null, 'even when this page is unstamped');
  assert.equal(usable({ data: data, at: NOW - DAY, build: '' }, '', NOW), data, 'an unstamped build reads its own');
  assert.equal(usable({ data: data, at: NOW - 7 * DAY - 1, build: 'b7' }, 'b7', NOW), null, 'older than a week');
  assert.equal(usable({ data: data, at: NOW - 7 * DAY, build: 'b7' }, 'b7', NOW), data);
  assert.equal(usable({ data: data, at: NOW + DAY, build: 'b7' }, 'b7', NOW), null, 'a clock that ran backwards');
  assert.equal(usable({ data: data, build: 'b7' }, 'b7', NOW), null, 'no timestamp');
  assert.equal(usable({ data: {}, at: NOW, build: 'b7' }, 'b7', NOW), null);
  assert.equal(usable(null, 'b7', NOW), null);
  assert.match(S3, /var OV_CACHE_MAX_AGE_MS_ = 7 \* 24 \* 3600 \* 1000;/);
  assert.match(extractFn(S3, 'ovWriteCache_'), /JSON\.stringify\(\{ data: data, at: Date\.now\(\), build: ovCacheBuild_\(\) \}\)/);
});

test('MFC-10: a snapshot whose paint throws is dropped and the page loads as if there were none', function () {
  const store = { 'k': '{"data":{"depts":[]},"at":1,"build":""}' };
  const log = [];
  let boom = true;
  const env = {
    OV_CACHE_KEY_: 'k',
    localStorage: { removeItem: function (k) { delete store[k]; } },
    ovRevealBody_: function () { log.push('reveal'); },
    ovRender_: function (d) { if (boom) throw new TypeError('Cannot read properties of undefined (reading \'rows\')'); log.push('render:' + d.depts.length); },
    ovSetCachedIndicator_: function (on) { log.push('pill:' + on); },
  };
  // ovLastData is assigned by the lifted function: give it a home in the same scope.
  // eslint-disable-next-line no-new-func
  const make = new Function(Object.keys(env).join(','), 'var ovLastData = "LIVE";\n' + extractFn(S3, 'ovDropCache_') + '\n' + extractFn(S3, 'ovPaintCached_')
    + '\nreturn { paint: ovPaintCached_, last: function () { return ovLastData; } };');
  const w = make.apply(null, Object.keys(env).map(function (k) { return env[k]; }));
  assert.equal(w.paint({ depts: [] }), false);
  assert.equal(store.k, undefined, 'the snapshot that cannot be painted is gone -- the next reload does not meet it again');
  assert.equal(w.last(), 'LIVE', 'the page\'s current payload is not replaced by the one that failed');
  assert.deepEqual(log, ['reveal', 'pill:false'], 'no "showing a saved snapshot" pill for a paint that failed');
  store.k = 'x'; boom = false; log.length = 0;
  assert.equal(w.paint({ depts: [1, 2] }), true);
  assert.deepEqual(log, ['reveal', 'render:2', 'pill:true']);
  assert.equal(store.k, 'x');
  // The load treats a failed paint exactly like no snapshot: skeleton, then the live fetch.
  const load = extractFn(S3, 'ovLoad_');
  assert.match(load, /var cached = ovReadCache_\(\);[\s\S]{0,260}if \(cached && !ovPaintCached_\(cached\)\) cached = null;\s*if \(cached\) \{\s*paintedFromCache = true;/);
  assert.ok(load.indexOf('.getCompanyOverview(') > load.indexOf('ovPaintCached_(cached)'), 'the live fetch is issued after, whatever the paint did');
  assert.match(extractFn(S3, 'ovReadCache_'), /if \(!data\) ovDropCache_\(\);/);
});

// ── MFC-11 (FO-261-4): the IR comparison preview ─────────────────────────

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'CompanyOverview.gs', 'QCDReport.gs',
          'DeptConfig.gs', 'Data.gs', 'NeonRead.gs', 'ExceptionDays.gs'],
  capture: ['SHEETS', 'EXCEPTION_DAYS_HEADERS'],
});
function install(excRows, user) {
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  h.state.userEmail = user || 'admin@x.com';
  const sheets = { 'DO NOT EDIT!': rosterGrid({ Alpha: ['Anna, 201'], Beta: ['Cara, 301'], Gamma: ['Gus, 401'] }),
    'DQE Historical Data': dqeSheet([]),
    'Access Control': [['Email', 'Department', 'Role'], ['mgr@x.com', 'Alpha', 'manager']] };
  sheets[h.consts.SHEETS.EXCEPTION_DAYS] = [h.consts.EXCEPTION_DAYS_HEADERS.slice()].concat(excRows || []);
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  h.state.cache.clear();
}
const EXC = [
  ['2026-12-11', 'Alpha', 'Alpha phones down', 'TRUE', 'admin@x.com', ''],
  ['2026-12-09', 'Alpha, Beta', 'Two-team outage', 'TRUE', 'admin@x.com', ''],
  ['2026-12-08', '', '8x8 outage (everyone)', 'TRUE', 'admin@x.com', ''],
  ['2026-12-04', 'Alpha', 'parked', 'FALSE', 'admin@x.com', ''],
  ['2026-12-03', 'Gamma', 'Gamma only', 'TRUE', 'admin@x.com', ''],
];

test('MFC-11: the page is given the one-department exception days of the viewer\'s own departments only', function () {
  install(EXC);
  const admin = h.call('resolveUser_', 'admin@x.com');
  assert.deepEqual(J(h.call('exceptionDaysByDeptFor_', admin)),
    { Gamma: ['2026-12-03'], Alpha: ['2026-12-09', '2026-12-11'], Beta: ['2026-12-09'] },
    'an admin: every department\'s; the all-department day and the parked row are not here');
  const mgr = h.call('resolveUser_', 'mgr@x.com');
  assert.equal(mgr.role, 'manager');
  assert.deepEqual(J(h.call('exceptionDaysByDeptFor_', mgr)), { Alpha: ['2026-12-09', '2026-12-11'] },
    'a manager: their own department\'s, never another team\'s outage days');
  assert.deepEqual(J(h.call('exceptionDaysByDeptFor_', { role: 'none', departments: [] })), {});
  assert.deepEqual(J(h.call('exceptionDaysByDeptFor_', null)), {});
  const code = src('Code.gs');
  assert.match(code, /tmpl\.exceptionDaysDeptJson = JSON\.stringify\(exceptionDaysByDeptFor_\(user\)\)\.replace\(\/<\/g, '\\\\u003c'\);/);
  assert.match(HTML, /window\.__EXCEPTION_DAYS_DEPT__ = <\?!= exceptionDaysDeptJson \?>;/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'ui-harness', 'build-harness.js'), 'utf8'),
    /html\.replace\('<\?!= exceptionDaysDeptJson \?>'/, 'the UI harness fills the placeholder');
});

test('MFC-11: the preview names the window the server will use, for a department with its own exception day', function () {
  install(EXC);
  const win = {
    __COMPANY_HOLIDAYS__: [],
    __EXCEPTION_DAYS__: ['2026-12-08'],
    __EXCEPTION_DAYS_DEPT__: J(h.call('exceptionDaysByDeptFor_', h.call('resolveUser_', 'admin@x.com'))),
  };
  const client = function (included) {
    return lift(S1 + '\n' + S6, ['isCompanyHolidayIso_', 'resolveComparisonWindow_'],
      { window: win, excIncludeOn_: function () { return !!included; } });
  };
  const c = client(false);
  const server = function (from, to, dept) { return J(h.call('computePriorWindow_', from, to, dept)); };
  // Mon 12-14 .. Fri 12-18 (5 workdays). Alpha lost 12-11 and 12-09 (its own) and 12-08 (everyone).
  const cases = [['2026-12-14', '2026-12-18'], ['2026-12-10', '2026-12-18'], ['2026-12-14', '2026-12-14'], ['2026-12-01', '2026-12-18']];
  ['Alpha', 'Beta', 'Gamma'].forEach(function (dept) {
    cases.forEach(function (w) {
      assert.deepEqual(c.resolveComparisonWindow_('prevPeriod', w[0], w[1], '', '', 'x', dept), server(w[0], w[1], dept),
        dept + ' ' + w.join('..'));
    });
  });
  // The day that used to be off: without the department the client counted Alpha\'s lost Friday as a workday.
  assert.deepEqual(c.resolveComparisonWindow_('prevPeriod', '2026-12-14', '2026-12-14', '', '', 'x', 'Alpha'), { from: '2026-12-10', to: '2026-12-10' });
  assert.deepEqual(c.resolveComparisonWindow_('prevPeriod', '2026-12-14', '2026-12-14', '', '', 'x'), { from: '2026-12-11', to: '2026-12-11' },
    'no department (a company figure): all-department days only, as the server\'s dept-less call');
  assert.deepEqual(server('2026-12-14', '2026-12-14'), { from: '2026-12-11', to: '2026-12-11' });
  // An admin who includes exception days counts them on both sides.
  assert.equal(client(true).isCompanyHolidayIso_('2026-12-11', false, 'Alpha'), false);
  assert.equal(c.isCompanyHolidayIso_('2026-12-11', false, 'Alpha'), true);
  assert.equal(c.isCompanyHolidayIso_('2026-12-11', false, 'Beta'), false, 'another department\'s day is a workday here');
  assert.equal(c.isCompanyHolidayIso_('2026-12-11', true, 'Alpha'), false, 'holidaysOnly still draws the day itself');
  assert.equal(c.isCompanyHolidayIso_('2026-12-11'), false, 'every existing two-argument caller reads as before');
  assert.equal(c.isCompanyHolidayIso_('2026-12-11', false, 'constructor'), false, 'a department named like an object member is just a name');
  // The Individual Report passes the department the run is for, on both paths.
  assert.match(extractFn(S6, 'irResolvePriorRange_'), /'Compare with', irRunDept_\(\)\);/);
  assert.match(S6, /resolveComparisonWindow_\(popMode, from, to, '', '', 'the compare control', irRunDept_\(\)\);/);
  assert.match(extractFn(S6, 'irRunDept_'), /return \(sq && !sq\.mixed && sq\.dept\) \|\| getRequestedDept\(\) \|\| null;/);
});
