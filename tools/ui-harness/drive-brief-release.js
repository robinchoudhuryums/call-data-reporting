'use strict';
/**
 * ASSERTING driver for BRF-1 (Operator State #100): the Insights ranked brief
 * (the UX-2 accordion) RELEASED to managers.
 *
 * Reads the two `brief` builds (build-harness.js <role> brief), whose user
 * envelope carries `briefManagers: true`:
 *   - MANAGER: the brief renders under the team cards (top line + rows, the
 *     Team row first among equals), the headline banner it replaces is hidden,
 *     the Team row opens the trend chart on Team total, and the "Default
 *     target" chip (when present) points at an admin, not at Alerts.
 *   - ADMIN: View-as keeps the brief (it previews what a manager now sees),
 *     and the Health page's "Released to managers" switch reads ticked and
 *     saves.
 * The default builds (switch off) keep the admin trial: drive-smoke checks the
 * manager has no brief and drive-crossstate that View-as hides it.
 *
 * Run: node drive-brief-release.js   (after gen-payloads + build-harness <role> brief)
 */
const path = require('path');
const { chromium } = require('playwright');
const { launchOptions } = require('./chromium-path');

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail: detail || '' });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  -- ' + detail : ''));
}

async function boot(browser, role, errors) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(role + ' pageerror: ' + e.message));
  // A resource the test page fetches from the network (fonts, a placeholder
  // link) failing is the machine's network, not the dashboard: every other
  // driver ignores it (the drive-admin / drive-crossstate filter). A page
  // error still fails.
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|Failed to load resource|ERR_FILE_NOT_FOUND/i.test(m.text())) errors.push(role + ' console: ' + m.text());
  });
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
  });
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '-brief.html'));
  await page.waitForTimeout(3000);
  return page;
}
async function openDept(page, meta) {
  await page.click('#my-dept-btn');
  await page.waitForTimeout(1500);
  await page.fill('#from-date', meta.from30);
  await page.fill('#to-date', meta.latest);
  await page.click('#refresh-btn');
  await page.waitForTimeout(4000);
}
const briefState = (page) => page.evaluate(() => {
  const disp = (el) => !!el && getComputedStyle(el).display !== 'none' && el.offsetParent !== null;
  const brief = document.getElementById('ins-brief');
  const rows = brief ? Array.from(brief.querySelectorAll('.ins-brief-row')) : [];
  const chip = brief && brief.querySelector('.ins-brief-default');
  const after = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
  return {
    viewAs: document.body.getAttribute('data-view-as'),
    shown: disp(brief), rows: rows.length,
    keys: rows.map((b) => b.getAttribute('data-brief-key')).join(','),
    top: brief ? ((brief.querySelector('.ins-brief-top') || {}).textContent || '') : '',
    headline: disp(document.getElementById('ins-headline')),
    hasBriefClass: !!(document.getElementById('insights-results') || { classList: { contains: () => false } }).classList.contains('ins-has-brief'),
    placed: after(document.getElementById('dept-team-strip'), brief) && after(brief, document.getElementById('dqe-table-title')),
    chipTitle: chip ? chip.getAttribute('title') : null,
  };
});

(async () => {
  const meta = require('./payloads/meta.json');
  const browser = await chromium.launch(launchOptions());
  const errors = [];

  // ---- manager --------------------------------------------------------------
  {
    const page = await boot(browser, 'manager', errors);
    await openDept(page, meta);
    const s = await briefState(page);
    record('manager: the released brief renders under the team cards, above the agent table (top line + section rows, no Trend row)',
      s.shown && s.placed && s.rows >= 2 && /(^|,)agents(,|$)/.test(s.keys) && !/trend/.test(s.keys) && /Answer rate|No calls/.test(s.top),
      JSON.stringify({ shown: s.shown, placed: s.placed, keys: s.keys, top: s.top.slice(0, 80) }));
    record('manager: the headline banner the brief replaces is hidden', s.hasBriefClass && !s.headline,
      JSON.stringify({ cls: s.hasBriefClass, headline: s.headline }));
    record('manager: the "Default target" chip shows (this dept has no target of its own) and points at an admin, not at an admin screen',
      !!s.chipTitle && /An admin can set one/.test(s.chipTitle) && !/Alerts/.test(s.chipTitle), String(s.chipTitle));
    // RG-1 (owner 2026-12-14): the Insights region's own header is gone while
    // the brief shows; its compare line sits on the brief's tools line, and
    // there is no comparison control at all (CA-2) or the old popover (CA-1).
    const rg = await page.evaluate(() => {
      const vis = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
      const res = document.getElementById('insights-results');
      const tools = document.querySelector('#ins-brief .ins-brief-tools');
      return {
        summary: vis(document.querySelector('#dept-insights-region > .ins-region-summary')),
        header: vis(res && res.querySelector(':scope > .ir-results-header')),
        teamInsights: vis(document.getElementById('ins-team-insights')),
        zone: vis(res && res.querySelector(':scope > .ds-zone')),
        leftover: res ? Array.from(res.children).filter(vis).map((e) => e.id || e.className).join(',') : '',
        control: !!document.getElementById('ins-compare-select') || !!document.getElementById('ins-compare-tools'),
        oldPopover: !!document.getElementById('ins-edit-popover') || !!document.getElementById('ins-edit-selection-btn'),
        compare: !!(tools && tools.querySelector('#ins-compare-line')) && /Comparing/.test((document.getElementById('ins-compare-line') || {}).textContent || ''),
      };
    });
    record('manager: the Insights header is gone under the brief, its compare line on the brief tools line, no comparison control',
      !rg.summary && !rg.header && !rg.teamInsights && !rg.zone && !rg.control && rg.compare && !rg.oldPopover,
      JSON.stringify(rg));
    // CA-1 / CA-2: the brief's run is the whole department (no agents) against
    // the immediately-preceding period (no explicit prior window).
    const lastIns = await page.evaluate(() => {
      const c = window.__HARNESS__.calls.filter((x) => x.fn === 'getInsightsReport');
      return c.length ? c[c.length - 1].args[0] : null;
    });
    record('manager: the brief runs the whole department against the preceding period',
      !!lastIns && Array.isArray(lastIns.agents) && lastIns.agents.length === 0 && !lastIns.priorFrom && !lastIns.priorTo,
      JSON.stringify(lastIns));
    await page.click('#ins-brief .ins-brief-row[data-brief-key="agents"]');
    await page.waitForTimeout(1200);
    const t = await page.evaluate(() => {
      const f = document.getElementById('ins-trend-fold');
      const slot = document.getElementById('ins-brief-slot-agents');
      const scope = Array.from(document.querySelectorAll('#ins-trend-scope .seg-btn'))
        .filter((b) => b.classList.contains('active')).map((b) => b.getAttribute('data-scope')).join(',');
      const cv = document.getElementById('ins-trend-chart');
      const cal = document.getElementById('ins-trend-calendar');
      return { inSlot: !!(slot && f && slot.contains(f)), open: !!(f && f.open), scope: scope,
        drawn: !!(cv && cv.offsetWidth > 0 && cv.offsetHeight > 0) || !!(cal && cal.offsetHeight > 0) };
    });
    record('manager: the Team row opens the trend chart in place, on Team total', t.inSlot && t.open && t.scope === 'team' && t.drawn,
      JSON.stringify(t));
    const unmocked = await page.evaluate(() => ((window.__HARNESS__ || {}).unmocked || []));
    record('manager: no unmocked server calls', !unmocked.length, unmocked.join(', '));
    await page.close();
  }

  // ---- admin: View-as previews it; the Health switch -------------------------
  {
    const page = await boot(browser, 'admin', errors);
    await openDept(page, meta);
    const before = await briefState(page);
    const opts = await page.evaluate(() => Array.from(document.querySelectorAll('#view-as-select option')).map((o) => o.value).filter(Boolean));
    await page.selectOption('#view-as-select', opts.indexOf('CSR') !== -1 ? 'CSR' : opts[0]);
    await page.waitForTimeout(3500);
    const va = await briefState(page);
    record('admin: View-as keeps the released brief (the preview matches what a manager now sees), headline still hidden',
      before.shown && va.viewAs === 'manager' && va.shown && va.rows >= 2 && !va.headline,
      JSON.stringify({ before: before.shown, viewAs: va.viewAs, shown: va.shown, rows: va.rows, headline: va.headline }));
    record('admin: the "Default target" chip names the Alerts setting, and in View-as uses the manager wording',
      !!before.chipTitle && /Set one in Alerts/.test(before.chipTitle) && !!va.chipTitle && /An admin can set one/.test(va.chipTitle),
      'admin: ' + before.chipTitle + ' | view-as: ' + va.chipTitle);
    await page.selectOption('#view-as-select', '');
    await page.waitForTimeout(2500);
    await page.evaluate(() => { document.querySelector('#admin-menu-btn').click(); document.querySelector('#system-health-btn').click(); });
    await page.waitForTimeout(2000);
    const h1 = await page.evaluate(() => {
      const sec = document.getElementById('health-release-section');
      const box = document.getElementById('health-release-brief');
      return { shown: !!sec && getComputedStyle(sec).display !== 'none', checked: !!(box && box.checked),
        state: ((document.getElementById('health-release-state') || {}).textContent || '').trim() };
    });
    record('admin: Health -> "Released to managers" reads ticked', h1.shown && h1.checked && /released/.test(h1.state), JSON.stringify(h1));
    await page.evaluate(() => {
      const box = document.getElementById('health-release-brief');
      box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true }));
      window.__HARNESS__.calls.length = 0;
      document.getElementById('health-release-save').click();
    });
    await page.waitForTimeout(800);
    const h2 = await page.evaluate(() => ({
      call: (window.__HARNESS__.calls.filter((c) => c.fn === 'saveInsightsBriefRelease')[0] || {}).args,
      status: ((document.getElementById('health-release-status') || {}).textContent || ''),
      state: ((document.getElementById('health-release-state') || {}).textContent || '').trim(),
    }));
    record('admin: unticking and Save withdraws it (one save call with enabled:false; the note says admin-only)',
      JSON.stringify(h2.call || null).indexOf('"enabled":false') !== -1 && /admin-only/.test(h2.status) && /admin-only/.test(h2.state),
      JSON.stringify(h2));

    // MFC-8 (scan F42): the admin's own session follows the save -- a View-as
    // opened next shows what a manager will now get, with no reload.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    await page.selectOption('#view-as-select', opts.indexOf('CSR') !== -1 ? 'CSR' : opts[0]);
    await page.waitForTimeout(3500);
    const vaOff = await briefState(page);
    record('MFC-8: after the withdrawal is saved, View-as in the same session shows no brief (the headline is back)',
      vaOff.viewAs === 'manager' && !vaOff.shown && vaOff.headline && !vaOff.hasBriefClass, JSON.stringify(vaOff));
    await page.selectOption('#view-as-select', '');
    await page.waitForTimeout(3500);

    // MFC-7 (scan F43): a region folded while the brief shows keeps its toggle.
    const fold = await page.evaluate(() => {
      const reg = document.getElementById('dept-insights-region');
      const sum = reg.querySelector(':scope > .ins-region-summary');
      const vis = () => getComputedStyle(sum).display !== 'none' && sum.getBoundingClientRect().height > 0;
      const out = { brief: getComputedStyle(document.getElementById('ins-brief')).display !== 'none',
        briefMode: reg.classList.contains('ins-region--brief'), openHidden: reg.open && !vis() };
      reg.open = false;
      out.foldedShown = vis();
      sum.click();
      out.reopened = reg.open;
      return out;
    });
    await page.waitForTimeout(600);
    record('MFC-7: with the brief showing, a folded Insights region shows its toggle and opens from it',
      fold.brief && fold.briefMode && fold.openHidden && fold.foldedShown && fold.reopened, JSON.stringify(fold));

    // MFC-5 (scan F10) + MFC-2 (scan F7): a run that fails with nothing saved
    // for that window takes the brief off the page, and the form that shows
    // in its place has no "Compare against" control.
    await page.evaluate(() => { window.__HARNESS__.failOnce = { getInsightsReport: 5 }; });
    await page.fill('#from-date', meta.ytdStart);
    await page.click('#refresh-btn');
    await page.waitForTimeout(4500);
    const failed = await page.evaluate(() => {
      const brief = document.getElementById('ins-brief');
      const form = document.getElementById('insights-form');
      const cmp = document.getElementById('ins-compare-mode');
      const err = document.querySelector('#insights-form .status-error, #ins-form-error');
      const shown = (e) => !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0;
      window.__HARNESS__.failOnce = {};
      return { brief: shown(brief), briefRows: brief ? brief.querySelectorAll('.ins-brief-row').length : -1,
        briefMode: document.getElementById('dept-insights-region').classList.contains('ins-region--brief'),
        form: shown(form), error: err ? err.textContent.trim().slice(0, 80) : null,
        compare: shown(cmp), compareRow: cmp ? getComputedStyle(cmp.closest('.ir-row')).display : null,
        compareValue: cmp ? cmp.value : null };
    });
    record('MFC-5: a failed Insights run leaves no brief on the page (the form and its error show instead)',
      !failed.brief && failed.briefRows === 0 && !failed.briefMode && failed.form && /injected failure/.test(failed.error || ''),
      JSON.stringify(failed));
    record('MFC-2: the fallback form does not draw the hidden "Compare against" row',
      failed.form && !failed.compare && failed.compareRow === 'none' && failed.compareValue === 'prevPeriod', JSON.stringify(failed));
    await page.close();
  }

  record('no page errors or console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  await browser.close();
  const failed = results.filter((r) => !r.pass).length;
  console.log('\n' + (results.length - failed) + '/' + results.length + ' checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
