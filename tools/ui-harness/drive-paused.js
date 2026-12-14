'use strict';
/**
 * ASSERTING driver for RP-1 (Operator State #99): an admin has PAUSED outbound
 * and direct call reporting for managers ("under construction").
 *
 * Reads the two `paused` builds (build-harness.js <role> paused):
 *   - MANAGER: every place a manager sees outbound shows the note instead --
 *     the My Department switch (Outbound / Inbound + outbound hidden, note
 *     beside it, inbound table), the Insights Outbound and Callbacks
 *     sections, the Overview tiles' Outbound row, the agent panel's Outbound
 *     tab -- and NO outbound endpoint is called. Direct is RELEASED (#98,
 *     DRL-1) and paused: its button hides, its note shows beside the switch,
 *     the Team Direct Calls panel shows its note, and getDirectCallReport is
 *     never called.
 *   - ADMIN: untouched -- the outbound view still fetches and renders, and no
 *     note shows anywhere.
 *
 * Run: node drive-paused.js   (after gen-payloads + build-harness <role> paused)
 */
const path = require('path');
const { chromium } = require('playwright');
const { launchOptions } = require('./chromium-path');

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail: detail || '' });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  -- ' + detail : ''));
}
const NOTE = 'Outbound call reporting is under construction. Moving to the new phone system.';
const OB_FNS = ['getDeptOutboundSummary', 'getOutboundReport', 'getOutboundDirectCallbacks',
  'getOutboundCalledBack', 'getOutboundUncalled', 'getOutboundDirectRepeats'];

async function boot(browser, role, errors) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(role + ' pageerror: ' + e.message));
  // Network noise (fonts / favicon unreachable on this machine) is not a page
  // defect -- the filter every asserting driver uses (HN-1, FO-261-27).
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource|ERR_FILE_NOT_FOUND/i.test(m.text())) errors.push(role + ' console: ' + m.text()); });
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
    localStorage.setItem('cdr.dept.direction', 'both');   // the default view a pause must override
  });
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '-paused.html'));
  await page.waitForTimeout(3000);
  return page;
}
async function openDept(page, meta) {
  await page.click('#my-dept-btn');
  await page.waitForTimeout(1500);
  await page.fill('#from-date', meta.from30);
  await page.fill('#to-date', meta.latest);
  await page.click('#refresh-btn');
  await page.waitForTimeout(3500);
}
const shown = (sel) => {
  const el = document.querySelector(sel);
  return !!el && getComputedStyle(el).display !== 'none' && el.offsetParent !== null;
};

(async () => {
  const meta = require('./payloads/meta.json');
  const browser = await chromium.launch(launchOptions());
  const errors = [];

  // ---- manager --------------------------------------------------------------
  {
    const page = await boot(browser, 'manager', errors);
    const ov = await page.evaluate(() => ({
      attr: document.body.getAttribute('data-reports-paused'),
      rows: Array.from(document.querySelectorAll('.ov-dept-tile .ov-dept-ob')).map((r) => r.textContent.replace(/\s+/g, ' ').trim()),
      tips: Array.from(document.querySelectorAll('.ov-dept-tile .ov-dept-ob')).map((r) => r.getAttribute('title')),
    }));
    record('manager: the page knows outbound + direct are paused', /\boutbound\b/.test(ov.attr || '') && /\bdirect\b/.test(ov.attr || ''), ov.attr);
    record('manager: every Overview tile\'s Outbound row reads "under construction" with the note on hover',
      ov.rows.length > 0 && ov.rows.every((t) => /^Outbound\s*under construction$/.test(t)) && ov.tips.every((t) => t === NOTE),
      JSON.stringify(ov.rows.slice(0, 3)));

    await openDept(page, meta);
    const st = await page.evaluate((args) => {
      const vis = new Function('return ' + args.shown)();   // eslint-disable-line no-new-func
      const btn = (k) => { const b = document.querySelector('#dept-dir-switch [data-dir-pick="' + k + '"]');
        return !!b && getComputedStyle(b).display !== 'none'; };
      const note = document.querySelector('.dept-dir-paused[data-paused-text="outbound"]');
      const dnote = document.querySelector('.dept-dir-paused[data-paused-text="direct"]');
      return {
        sw: vis('#dept-dir-switch'), in: btn('in'), out: btn('out'), both: btn('both'), direct: btn('direct'),
        note: note && getComputedStyle(note).display !== 'none' ? note.textContent : null,
        dnote: !!dnote && getComputedStyle(dnote).display !== 'none',
        inTable: vis('#agents-in-wrap'), obTable: vis('#agents-ob-wrap'), tob: vis('#dept-team-outbound'),
        tdc: vis('#dept-team-direct'),
        tdcNote: (function () { const n = document.querySelector('#dept-team-direct .report-paused-note[data-paused-text="direct"]');
          return !!n && getComputedStyle(n).display !== 'none'; })(),
        dcCalls: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallReport').length,
        obHead: (document.getElementById('ins-ob-fold-head') || {}).textContent || '',
        obFold: vis('#ins-ob-fold'),
        obBody: ((document.getElementById('ins-ob-kpis') || {}).textContent || '').trim(),
        cbHead: (document.getElementById('ins-cb-fold-head') || {}).textContent || '',
        cbFold: vis('#ins-cb-fold'),
        cbState: ((document.getElementById('ins-cb-state') || {}).textContent || '').trim(),
        calls: (window.__HARNESS__.calls || []).map((c) => c.fn).filter((f) => args.fns.indexOf(f) !== -1),
      };
    }, { shown: shown.toString(), fns: OB_FNS });
    record('manager: the switch keeps Inbound, hides Outbound and Inbound + outbound, and the note sits beside it',
      st.sw && st.in && !st.out && !st.both && !st.direct && st.note === NOTE,
      JSON.stringify({ sw: st.sw, in: st.in, out: st.out, both: st.both, direct: st.direct, note: st.note }));
    record('manager: the table is the inbound table even though the saved view was Inbound + outbound',
      st.inTable && !st.obTable && !st.tob, JSON.stringify({ inT: st.inTable, obT: st.obTable, tob: st.tob }));
    record('manager: Direct is released (#98) and paused -- no Direct button, its note beside the switch, the Team Direct Calls panel shows only its note, no direct-call request',
      !st.direct && st.dnote && st.tdc && st.tdcNote && st.dcCalls === 0,
      JSON.stringify({ direct: st.direct, dnote: st.dnote, tdc: st.tdc, tdcNote: st.tdcNote, calls: st.dcCalls }));
    record('manager: the Insights Outbound section stays and says it is under construction',
      st.obFold && st.obHead === 'under construction' && st.obBody === NOTE, JSON.stringify({ head: st.obHead, body: st.obBody }));
    record('manager: the Insights Callbacks section stays and says it is under construction',
      st.cbFold && st.cbHead === 'under construction' && st.cbState === NOTE, JSON.stringify({ head: st.cbHead, body: st.cbState }));

    // The agent panel's Outbound tab.
    const rows = page.locator('#agents-tbody tr[data-agent]');
    await rows.first().waitFor({ state: 'visible', timeout: 10000 });
    await rows.first().click();
    await page.waitForTimeout(2500);
    const tab = page.locator('#ap-panel #ap-tab-out');
    let ap = { tab: false };
    if (await tab.count()) {
      await tab.click();
      await page.waitForTimeout(800);
      ap = await page.evaluate(() => {
        const p = document.getElementById('ap-panel');
        const t = p.querySelector('#ap-tab-out');
        return { tab: true, count: !!t.querySelector('.ap-tab-n'),
          list: ((p.querySelector('.ap-list') || {}).textContent || '').trim(),
          kpi: Array.from(p.querySelectorAll('.ap-kpis .report-paused')).map((n) => n.textContent.trim()),
          strip: Array.from(p.querySelectorAll('.ap-day')).map((d) => d.getAttribute('title') || '') };
      });
    }
    record('manager: the agent panel\'s Outbound tab has no count and shows the note; its figures show it too',
      ap.tab && !ap.count && ap.list === NOTE && ap.kpi.length === 1 && ap.kpi[0] === NOTE,
      JSON.stringify({ tab: ap.tab, count: ap.count, list: ap.list, kpi: ap.kpi }));
    record('manager: the day strip names the pause on every day',
      ap.tab && ap.strip.length > 0 && ap.strip.every((t) => /outbound reporting under construction/.test(t)),
      JSON.stringify((ap.strip || []).slice(0, 2)));

    const calls = await page.evaluate((fns) => (window.__HARNESS__.calls || []).map((c) => c.fn).filter((f) => fns.indexOf(f) !== -1), OB_FNS);
    record('manager: no outbound endpoint was called', calls.length === 0, JSON.stringify(calls));
    await page.close();
  }

  // ---- admin: untouched -----------------------------------------------------
  {
    const page = await boot(browser, 'admin', errors);
    const ov = await page.evaluate(() => ({
      attr: document.body.getAttribute('data-reports-paused'),
      under: Array.from(document.querySelectorAll('.ov-dept-ob')).filter((r) => /under construction/.test(r.textContent)).length,
    }));
    record('admin: nothing reads as paused and no tile says "under construction"', !ov.attr && ov.under === 0, JSON.stringify(ov));
    await openDept(page, meta);
    const st = await page.evaluate((fns) => {
      const b = document.querySelector('#dept-dir-switch [data-dir-pick="both"]');
      const notes = Array.from(document.querySelectorAll('.report-paused-note, .report-paused'))
        .filter((n) => getComputedStyle(n).display !== 'none' && n.offsetParent !== null).length;
      return { both: !!b && getComputedStyle(b).display !== 'none',
        obTable: getComputedStyle(document.getElementById('agents-ob-wrap')).display !== 'none',
        notes: notes,
        called: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDeptOutboundSummary').length };
    }, OB_FNS);
    record('admin: the outbound view still loads and shows, with no note anywhere',
      st.both && st.obTable && st.called > 0 && st.notes === 0, JSON.stringify(st));

    // View-as a manager shows the manager page: the note appears, the view falls back.
    const opts = await page.evaluate(() => Array.from((document.getElementById('view-as-select') || { options: [] }).options).map((o) => o.value).filter(Boolean));
    if (opts.length) {
      await page.selectOption('#view-as-select', opts[0]);
      await page.waitForTimeout(3500);
      const va = await page.evaluate(() => {
        const n = document.querySelector('.dept-dir-paused[data-paused-text="outbound"]');
        return { attr: document.body.getAttribute('data-reports-paused'),
          note: !!n && getComputedStyle(n).display !== 'none' };
      });
      record('admin View-as a manager: the preview shows the pause', /\boutbound\b/.test(va.attr || '') && va.note, JSON.stringify(va));
      await page.selectOption('#view-as-select', '');
      await page.waitForTimeout(1500);
      const back = await page.evaluate(() => document.body.getAttribute('data-reports-paused'));
      record('admin leaving View-as: the pause no longer applies', !back, String(back));
    } else {
      record('admin View-as a manager: the preview shows the pause', false, 'no #view-as-select options');
    }
    await page.close();
  }

  record('no page errors or console errors', errors.length === 0, errors.slice(0, 4).join(' | '));
  await browser.close();
  const failed = results.filter((r) => !r.pass);
  console.log((results.length - failed.length) + '/' + results.length + ' checks passed');
  if (failed.length) { console.log('FAILED:'); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
