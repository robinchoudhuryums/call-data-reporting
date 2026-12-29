'use strict';
/**
 * CI-grade smoke driver (F7). Deterministic PASS/FAIL — no screenshots to eyeball,
 * no human judgement — so it can gate `npm run ci:ui`. The sibling drivers
 * (drive.js / drive-insights.js / drive-phase3.js) stay exploratory: they emit
 * shots + reports for a person to read.
 *
 * It asserts the failure classes the .gs unit harness structurally CANNOT see:
 *   1. Page/console errors while booting every page as admin AND manager.
 *   2. Unmocked RPCs beyond a known allowlist (a renamed/new endpoint the
 *      fixtures don't cover shows up here instead of as a silent empty panel).
 *   3. BLANK chart canvases — a canvas that is laid out and visible but whose
 *      pixels are entirely uniform. This is the R12-1 class (blank missed
 *      chart) and the reason this driver exists.
 *   4. Horizontal document overflow (a layout that pushes the page sideways),
 *      at desktop width AND at phone width (CL-9).
 *
 * Run: node drive-smoke.js [admin|manager]   (after gen-payloads/gen-phase3 + build-harness)
 *   With no argument it checks both roles, one after the other. SPEED-2: ci.mjs
 *   runs it as two shards (`admin`, `manager`) side by side -- each pass of the
 *   role loop boots its own pages and shares nothing with the other role.
 */
require('./clock.js');   // STH-7: isoDaysAgo counts from the page's day
const path = require('path');
const { chromium } = require('playwright');
const { launchOptions } = require('./chromium-path');

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail: detail || '' });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  -- ' + detail : ''));
}

// RPCs the fixtures deliberately do not mock. getInboundHeatmap is Neon-backed
// and its panel MUST hide silently on failure -- that behavior is part of the
// audit, so an "unmocked" report for it is expected, not a regression.
const UNMOCKED_OK = new Set(['getInboundHeatmap', 'getInboundReport',
  'getDirectCallReport', 'getCallerLookup', 'logReportUsage']);

// Chart canvases that are legitimately absent/empty in the fixture (no data),
// keyed by canvas id. Everything else must render actual pixels when visible.
const BLANK_OK = new Set(['ir-spark-canvas']);

async function bootPage(browser, role, viewport) {
  const page = await browser.newPage({ viewport: viewport || { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e && e.message ? e.message : e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
  });
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '.html'));
  await page.waitForTimeout(2500);
  return { page, errors };
}

// Step 3: an Insights section the admin's brief accordion holds opens from its
// ROW (setting the section's own `open` would leave it inside a hidden slot);
// anywhere else -- a manager, View-as -- it opens in place as before.
async function openInsSection(page, id) {
  await page.evaluate((sid) => {
    const el = document.getElementById(sid);
    if (!el) return;
    const slot = el.closest('.ins-brief-slot');
    if (slot) {
      const btn = document.querySelector('#ins-brief .ins-brief-row[data-brief-key="' + slot.getAttribute('data-brief-slot') + '"]');
      if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
      return;
    }
    if (!el.open) el.open = true;
  }, id);
}

/**
 * A canvas is BLANK when every sampled pixel is identical. Reads the bitmap in
 * page context; skips canvases that aren't visible or have no layout box (those
 * are legitimately un-rendered, e.g. a chart on a hidden tab).
 */
async function blankCanvases(page) {
  return page.evaluate((blankOkIds) => {
    const out = [];
    document.querySelectorAll('canvas').forEach((c) => {
      if (blankOkIds.includes(c.id)) return;
      if (!c.offsetParent) return;                       // hidden
      // Closed-<details> content is skipped rendering (content-visibility)
      // but newer Chromium still answers offsetParent/gBCR for it via forced
      // layout -- a chart inside a collapsed fold is legitimately undrawn.
      if (c.closest('details:not([open])')) return;
      const r = c.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) return;         // not laid out / sparkline-sized
      let ctx;
      try { ctx = c.getContext('2d'); } catch (e) { return; }
      if (!ctx) return;
      let data;
      try { data = ctx.getImageData(0, 0, c.width, c.height).data; } catch (e) { return; }
      if (!data || !data.length) return;
      const first = [data[0], data[1], data[2], data[3]].join(',');
      let varied = false;
      // Sample every ~200th pixel: enough to catch "entirely uniform" cheaply.
      for (let i = 0; i < data.length; i += 800) {
        if ([data[i], data[i + 1], data[i + 2], data[i + 3]].join(',') !== first) { varied = true; break; }
      }
      if (!varied) out.push(c.id || c.className || '(anonymous canvas)');
    });
    return out;
  }, Array.from(BLANK_OK));
}

/**
 * T-9: the count of canvases that are visible, laid out AND drawn (varied
 * pixels). blankCanvases() above is VACUOUS when no canvas rendered at all --
 * "chart never created" and "canvas hidden by chartUnavailable_" both pass
 * it -- so each page also asserts a POSITIVE floor of drawn canvases.
 */
async function drawnCanvasCount(page, within) {
  return page.evaluate((scope) => {
    const root = scope ? document.querySelector(scope) : document;
    if (!root) return 0;
    let n = 0;
    root.querySelectorAll('canvas').forEach((c) => {
      if (!c.offsetParent) return;
      if (c.closest('details:not([open])')) return;
      const r = c.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) return;
      let ctx, data;
      try { ctx = c.getContext('2d'); data = ctx && ctx.getImageData(0, 0, c.width, c.height).data; } catch (e) { return; }
      if (!data || !data.length) return;
      const first = [data[0], data[1], data[2], data[3]].join(',');
      for (let i = 0; i < data.length; i += 800) {
        if ([data[i], data[i + 1], data[i + 2], data[i + 3]].join(',') !== first) { n++; return; }
      }
    });
    return n;
  }, within || null);
}

// T-9: the drawn-canvas FLOOR per page. Overview = the 30-day trend chart;
// dept = the missed hour-of-day chart + the Insights region's charts (which
// render open inline); escalations has none (a worklist, no chart).
const MIN_DRAWN = { overview: 1, dept: 2, escalations: 0 };

async function horizontalOverflow(page) {
  return page.evaluate(() => {
    const d = document.documentElement;
    return d.scrollWidth - d.clientWidth;   // >0 means the page scrolls sideways
  });
}

/**
 * CL-9 (broad-scan 2026-10-01): PHONE WIDTH. Every check above ran at 1440 px,
 * so the overflow assertion never saw the widths where layouts actually break
 * (a fixed-width table, a long unbroken label, a min-width control row). The
 * pass below re-renders every page at PHONE_WIDTH and asserts the page does not
 * scroll sideways. Two helpers keep that assertion honest:
 *  - overflowMeasurable: a `overflow-x: hidden|clip` on <html>/<body> would make
 *    scrollWidth === clientWidth no matter what sticks out, turning the check
 *    vacuous -- so that is asserted to be absent, not assumed.
 *  - wideOffenders: when the check fails, name the elements that reach past the
 *    viewport with no scrolling/clipping ancestor (the ones that cause it), so a
 *    failure says WHAT is too wide, not just that something is.
 * 360 px is the narrowest common phone viewport; anything that fits it fits the
 * wider ones.
 */
const PHONE_WIDTH = 360;

/**
 * The phone pass is its own FRESH boot at PHONE_WIDTH, not the desktop page
 * resized: by the end of the desktop flows a modal can still be open, and an
 * open modal both intercepts clicks and scroll-locks <body> (overflow:hidden) --
 * which is exactly the vacuous state overflowMeasurable exists to refuse. A
 * phone user also LOADS the page at phone width, so the boot itself is under
 * test. Errors and unmocked RPCs on this page are asserted here, since the
 * desktop page's checks cannot see them.
 */
async function phonePass(browser, role) {
  const { page, errors } = await bootPage(browser, role, { width: PHONE_WIDTH, height: 780 });
  const tag = role + '@' + PHONE_WIDTH;
  record(tag + ': overflow is measurable (html/body do not clip it)', await overflowMeasurable(page));
  for (const [name, sel] of [['overview', '#overview-btn'], ['dept', '#my-dept-btn'],
                             ['escalations', '#escalations-btn']]) {
    const btn = page.locator(sel);
    const reachable = (await btn.count()) > 0 && await btn.isVisible();
    record(tag + ': ' + name + ' tab is reachable', reachable, sel);
    if (!reachable) continue;
    await btn.click();
    await page.waitForTimeout(name === 'dept' ? 4000 : 1800);
    const over = await horizontalOverflow(page);
    record(tag + '/' + name + ': no horizontal page overflow', over <= 0,
      over > 0 ? 'scrollWidth-clientWidth=' + over + ' -- ' + (await wideOffenders(page)).join(', ') : '');
  }
  const unmocked = await page.evaluate(() => (window.__HARNESS__ || {}).unmocked || []);
  const unexpected = unmocked.filter((n) => !UNMOCKED_OK.has(n));
  record(tag + ': no unexpected unmocked RPCs', unexpected.length === 0, Array.from(new Set(unexpected)).join(', '));
  const realErrors = errors.filter((e) => !/favicon|Failed to load resource|ERR_FILE_NOT_FOUND/i.test(e));
  record(tag + ': no page/console errors', realErrors.length === 0,
    Array.from(new Set(realErrors)).slice(0, 4).join(' | '));
  await page.close();
}

// F47 (broad-scan 2026-10-14): a YTD chart range saved from an earlier visit
// is FETCHED at boot -- it used to draw 90 days under a lit YTD button, and a
// click on YTD did nothing because the range was already "selected".
// QH1-QH4 (owner 2026-11-24), on a fresh page with no saved Insights prefs:
//   QH4 -- nobody has picked a view, so the window picks it: Monthly for the
//          one-day landing window, Daily for Last 30 days; a clicked view
//          then wins and is saved as a choice.
//   QH1 -- the chart is stacked above the table, both at the section's full
//          width, and the table has no sideways scroll.
//   QH3 -- queues with no calls this period sit behind one fold row that
//          names them, and have no line on the chart.
//   QH2 -- a violation date marks its day on the chart (hover and focus; the
//          label marks them all), on Daily, Monthly and Calendar; a click
//          still opens the Daily breakdown.
async function qhPass(browser, role) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e && e.message ? e.message : e)));
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
  });
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '.html'));
  await page.waitForTimeout(2000);
  await page.click('#my-dept-btn');
  await page.waitForTimeout(3500);
  await openInsSection(page, 'ins-qh-fold');
  await page.waitForTimeout(1500);
  const tag = role + ': ';
  const read = () => page.evaluate(() => {
    const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, w: b.width }; };
    const c = document.getElementById('ins-qh-chart');
    const ch = (c && window.Chart) ? Chart.getChart(c) : null;
    const tc = document.querySelector('.ins-qh-table-card');
    const tb = document.getElementById('ins-qh-tbody');
    const cal = document.getElementById('ins-qh-calendar');
    const toggle = document.querySelector('.ins-qh-empty-toggle');
    const emptyRows = tb ? Array.from(tb.querySelectorAll('tr.ins-qh-row.ins-qh-empty')) : [];
    return {
      cols: box(document.querySelector('.ins-qh-cols')), chart: box(document.getElementById('ins-qh-chart-card')), table: box(tc),
      scroll: tc ? [tc.scrollWidth, tc.clientWidth] : null,
      view: ((document.querySelector('#ins-qh-chart-view .seg-btn.active') || {}).getAttribute || function () { return ''; }).call(document.querySelector('#ins-qh-chart-view .seg-btn.active') || document.body, 'data-view') || '',
      title: (document.getElementById('ins-qh-chart-title') || {}).textContent || '',
      lines: ch ? ch.data.datasets.map((d) => d.label) : [],
      widths: ch ? ch.data.datasets.map((d) => d.borderWidth) : [],
      xTicks: ch ? ch.scales.x.ticks.map((t) => String(t.label)) : [],
      firstLabel: ch ? String(ch.data.labels[0]) : '',
      marks: ch ? (ch.$qhMarks || null) : null,
      calMarks: cal ? cal.querySelectorAll('.is-viol-mark').length : 0,
      fold: toggle ? toggle.textContent.trim() : '', foldOpen: toggle ? toggle.getAttribute('aria-expanded') : '',
      emptyNames: emptyRows.map((r) => r.getAttribute('data-queue')),
      emptyShown: emptyRows.filter((r) => getComputedStyle(r).display !== 'none').length,
      liveRows: tb ? tb.querySelectorAll('tr.ins-qh-row:not(.ins-qh-empty)').length : 0,
      dailyOpen: !!(document.getElementById('ins-qh-daily') || {}).open,
    };
  });
  const savedPrefs = () => page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('cdr.ins.prefs.v2:' + ((window.__USER__ && window.__USER__.email) || '')) || '{}'); } catch (e) { return {}; }
  });
  const viewBtn = async (v) => {
    await page.evaluate((x) => { const b = document.querySelector('#ins-qh-chart-view .seg-btn[data-view="' + x + '"]'); if (b && !b.disabled) b.click(); }, v);
    await page.waitForTimeout(900);
  };

  // QH4: the landing window is one day -> no daily line -> Monthly.
  const oneDay = await read();
  await page.locator('#date-presets .date-preset-chip', { hasText: 'Last 30 days' }).click();
  await page.waitForTimeout(3500);
  await openInsSection(page, 'ins-qh-fold');
  await page.waitForTimeout(1200);
  const month = await read();
  const before = await savedPrefs();
  record(tag + 'QH4 with no view picked the window chooses: Monthly for a one-day window, Daily for Last 30 days',
    oneDay.view === 'monthly' && month.view === 'daily' && / · daily · /.test(month.title) && before.qhViewPicked !== true,
    JSON.stringify({ oneDay: oneDay.view, month: month.view, title: month.title, picked: before.qhViewPicked }));

  // FO-260-3: the Daily axis says "Oct 26"; the label under it is still the date.
  record(tag + 'FO-260-3 the queue chart\'s Daily axis prints short dates ("Oct 26") over ISO labels',
    month.xTicks.length > 1 && month.xTicks.every((t) => /^[A-Z][a-z]{2} \d{1,2}$/.test(t)) && /^\d{4}-\d{2}-\d{2}$/.test(month.firstLabel),
    JSON.stringify({ ticks: month.xTicks.slice(0, 4), firstLabel: month.firstLabel }));

  // QH1: stacked, full width, no sideways scroll.
  const full = (b) => !!(b && month.cols && b.w >= month.cols.w - 2);
  record(tag + 'QH1 the queue chart sits above its table, both at the section\'s full width, and the table does not scroll sideways',
    !!month.chart && !!month.table && month.chart.bottom <= month.table.top + 1 && full(month.chart) && full(month.table)
      && month.scroll[0] <= month.scroll[1] + 1,
    JSON.stringify({ cols: month.cols, chart: month.chart, table: month.table, scroll: month.scroll }));

  // QH3: the fold row, and no line for a queue with no calls in the span.
  await page.evaluate(() => { const t = document.querySelector('.ins-qh-empty-toggle'); if (t) t.click(); });
  await page.waitForTimeout(300);
  const opened = await read();
  await page.evaluate(() => { const t = document.querySelector('.ins-qh-empty-toggle'); if (t) t.click(); });
  await page.waitForTimeout(300);
  const closed = await read();
  const n = month.emptyNames.length;
  record(tag + 'QH3 queues with no calls this period sit behind one row that names them, open on a click, and have no line on the chart',
    n > 0 && month.liveRows > 0 && month.emptyShown === 0 && month.foldOpen === 'false'
      && new RegExp('^' + n + ' queues? with no calls this period: ').test(month.fold)
      && month.emptyNames.slice(0, 3).every((q) => month.fold.indexOf(q) !== -1)
      && month.emptyNames.every((q) => month.lines.indexOf(q) === -1)
      && opened.emptyShown === n && opened.foldOpen === 'true' && closed.emptyShown === 0 && closed.foldOpen === 'false',
    JSON.stringify({ fold: month.fold, empty: month.emptyNames, lines: month.lines, opened: opened.emptyShown, closed: closed.emptyShown }));

  // QH2: a violation date marks its day. Open the first queue that has dates.
  const haveChips = await page.evaluate(() => {
    const chip = document.querySelector('#ins-qh-tbody tr:not(.ins-qh-empty) .ins-viol-date');
    if (!chip) return null;
    const detail = chip.closest('tr.qcd-detail-row');
    const row = detail ? detail.previousElementSibling : null;
    const t = row ? row.querySelector('.qcd-expand-toggle') : null;
    if (t && t.getAttribute('aria-expanded') !== 'true') t.click();
    const box = chip.closest('.qcd-detail-viol');
    return { queue: chip.getAttribute('data-queue'), n: box.querySelectorAll('.ins-viol-date').length };
  });
  await page.waitForTimeout(400);
  if (!haveChips) {
    record(tag + 'QH2 a violation date marks its day on the queue chart', false, 'the fixture has no violation dates in this window');
  } else {
    const chip = '#ins-qh-tbody tr:not(.ins-qh-empty) .ins-viol-date';
    const label = '#ins-qh-tbody tr:not(.ins-qh-empty) .ins-viol-label';
    const base = (await read()).widths;
    await page.hover(chip); await page.waitForTimeout(300);
    const hov = await read();
    await page.hover(label); await page.waitForTimeout(300);
    const all = await read();
    await page.mouse.move(4, 4); await page.waitForTimeout(300);
    const out = await read();
    await page.focus(chip); await page.waitForTimeout(300);
    const foc = await read();
    await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
    await page.waitForTimeout(300);
    const blur = await read();
    await page.focus(label); await page.waitForTimeout(300);
    const focAll = await read();
    await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
    await page.waitForTimeout(300);
    const idx = hov.lines.indexOf(haveChips.queue);
    record(tag + 'QH2 hovering or focusing a violation date marks that day on its queue\'s line; the label marks every listed day; leaving clears it',
      !!hov.marks && hov.marks.points.length === 1 && hov.marks.datasetIndex === idx && idx >= 0
        && (base.length < 3 || hov.widths[idx] > base[idx])
        && !!all.marks && all.marks.points.length === haveChips.n
        && out.marks === null && String(out.widths) === String(base)
        && !!foc.marks && foc.marks.points.length === 1 && blur.marks === null
        && !!focAll.marks && focAll.marks.points.length === haveChips.n,
      JSON.stringify({ chips: haveChips, hover: hov.marks, all: all.marks && all.marks.points.length, out: out.marks, focus: foc.marks,
        focusLabel: focAll.marks && focAll.marks.points.length, base: base, hovW: hov.widths }));

    // Monthly: the month is marked, with how many violation days it holds.
    await viewBtn('monthly');
    const picked = await savedPrefs();
    await page.hover(label); await page.waitForTimeout(300);
    const mon = await read();
    await page.mouse.move(4, 4); await page.waitForTimeout(200);
    const monTotal = mon.marks ? mon.marks.points.reduce((a, p) => a + p.count, 0) : 0;
    // The Monthly series holds COMPLETE months only, and a mark can land only on
    // a month the axis shows (the chart's $qhView.monthKeys). So once the
    // window runs into a new month, that month's violation days have no point
    // to mark: expect the days whose month IS on the axis (date-proof -- this
    // check used to expect every listed day and went red on the 11th).
    const monWant = await page.evaluate(() => {
      const chip = document.querySelector('#ins-qh-tbody tr:not(.ins-qh-empty) .ins-viol-date');
      const box = chip && chip.closest('.qcd-detail-viol');
      const c = document.getElementById('ins-qh-chart');
      const ch = (c && window.Chart) ? Chart.getChart(c) : null;
      const keys = (ch && ch.$qhView && ch.$qhView.monthKeys) || [];
      const dates = box ? Array.prototype.map.call(box.querySelectorAll('.ins-viol-date'), (c) => c.getAttribute('data-date') || '') : [];
      return { onAxis: dates.filter((d) => keys.indexOf(d.slice(0, 7)) !== -1).length, all: dates.length, keys: keys.slice(-2) };
    });
    record(tag + 'QH2 on Monthly a violation date marks its month and says how many violation days the month holds; QH4 the clicked view is saved as a choice',
      mon.view === 'monthly' && monTotal === monWant.onAxis
        && (monWant.onAxis === 0 ? !mon.marks : (!!mon.marks && mon.marks.points.length >= 1))
        && (!mon.marks || mon.marks.points.every((p) => /^\d+ violation days?$/.test(p.note || '')))
        && picked.qhViewPicked === true && picked.qhChartView === 'monthly',
      JSON.stringify({ marks: mon.marks, want: monWant, saved: [picked.qhChartView, picked.qhViewPicked] }));

    // Calendar: the day cells are outlined (only days on the month shown).
    // The calendar opens on the window's MOST RECENT month, which need not
    // hold a violation day (on the 2nd of a month it holds one day), so page
    // back to a month that does before hovering -- the check must not depend
    // on today's date. Expected = this queue's violation days on that month.
    await viewBtn('calendar');
    const violDates = await page.evaluate(() => {
      const chip = document.querySelector('#ins-qh-tbody tr:not(.ins-qh-empty) .ins-viol-date');
      const box = chip && chip.closest('.qcd-detail-viol');
      return box ? Array.prototype.map.call(box.querySelectorAll('.ins-viol-date'), (c) => c.getAttribute('data-date')) : [];
    });
    const calShows = () => page.evaluate((dates) => {
      const host = document.getElementById('ins-qh-calendar');
      const cells = host ? Array.prototype.map.call(host.querySelectorAll('.ins-cal-cell[data-iso]'), (c) => c.getAttribute('data-iso')) : [];
      return { cells: cells.length, hits: dates.filter((d) => cells.indexOf(d) !== -1).length };
    }, violDates);
    let calAt = await calShows();
    for (let step = 0; step < 13 && calAt.hits === 0; step++) {
      const moved = await page.evaluate(() => {
        const b = document.querySelector('#ins-qh-calendar .ins-cal-nav-btn[aria-label="Previous month"][data-cal-nav]');
        if (!b) return false;
        b.click();
        return true;
      });
      if (!moved) break;
      await page.waitForTimeout(400);
      calAt = await calShows();
    }
    await page.hover(label); await page.waitForTimeout(300);
    const cal = await read();
    await page.mouse.move(4, 4); await page.waitForTimeout(200);
    const calOut = await read();
    record(tag + 'QH2 on the Calendar the violation days are outlined, and cleared on leaving',
      cal.view !== 'calendar' || (calAt.hits >= 1 && cal.calMarks === calAt.hits && calOut.calMarks === 0),
      JSON.stringify({ view: cal.view, onMonth: calAt.hits, marked: cal.calMarks, after: calOut.calMarks, dates: violDates }));

    // The click is still the jump to the Daily breakdown.
    await page.click(chip);
    await page.waitForTimeout(500);
    const jumped = await read();
    record(tag + 'QH2 clicking a violation date still opens that day in the Daily breakdown', jumped.dailyOpen, JSON.stringify({ dailyOpen: jumped.dailyOpen }));
  }
  record(tag + 'QH the Queue health pass raised no page error', errors.length === 0, errors.join(' | '));
  await page.close();
}

// MD4 follow-ons (owner 2026-11-20), on a fresh page so the main walk's state
// is untouched:
//   F-a -- an agent card's "open Individual Report" link works when the brief
//          holds the Agents section. #ins-brief sits outside #insights-page,
//          where the handler used to be bound, so for the admin it did nothing.
//   F-b -- By agent has a Daily view on a window short enough to ship the
//          per-agent day series (the 30-day payload), and a pre-MD4 prefs blob
//          left on a "Queue:" Trend entry lands in Queue health once.
async function md4Pass(browser, role) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e && e.message ? e.message : e)));
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
    // A prefs blob from before MD4 (the Trend chart was on "Queue:
    // Violations"), written BEFORE any page script runs on the second load.
    // The key is per user (insPrefsKey_), so the first load only learns it;
    // seeding after a load raced the page's own late prefs saves.
    try {
      const key = sessionStorage.getItem('md4.key');
      if (key && !sessionStorage.getItem('md4.seeded')) {
        sessionStorage.setItem('md4.seeded', '1');
        localStorage.setItem(key, '{"trendMetric":"queues","queueMetric":"violations","trendView":"monthly"}');
      }
    } catch (e) { /* storage blocked: the check below reports it */ }
  });
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '.html'));
  await page.waitForTimeout(2000);
  const seeded = await page.evaluate(() => {
    try {
      const who = (window.__USER__ && window.__USER__.email) || '';
      sessionStorage.setItem('md4.key', 'cdr.ins.prefs.v2:' + who);
      return true;
    } catch (e) { return false; }
  }).catch(() => false);
  if (seeded) { await page.reload(); await page.waitForTimeout(2500); }
  await page.click('#my-dept-btn');
  await page.waitForTimeout(3500);
  await page.locator('#date-presets .date-preset-chip', { hasText: 'Last 30 days' }).click();
  await page.waitForTimeout(3500);
  const tag = role + ': MD4 ';
  const click = async (sel) => { await page.evaluate((x) => { const b = document.querySelector(x); if (b) b.click(); }, sel); await page.waitForTimeout(800); };

  if (seeded) {
    const heal = await page.evaluate(() => {
      const f = document.getElementById('ins-qh-fold');
      const row = document.querySelector('#ins-brief .ins-brief-row[data-brief-key="queue"]');
      const sel = document.getElementById('ins-trend-metric');
      let saved = {};
      try {
        const who = (window.__USER__ && window.__USER__.email) || '';
        saved = JSON.parse(localStorage.getItem('cdr.ins.prefs.v2:' + who) || '{}');
      } catch (e) {}
      return { open: !!(f && f.open), row: row ? row.getAttribute('aria-expanded') : null,
        trendMetric: sel ? sel.value : '', qhMetric: (document.getElementById('ins-qh-chart-metric') || {}).value,
        savedTrend: saved.trendMetric, title: (document.getElementById('ins-qh-chart-title') || {}).textContent || '' };
    });
    record(tag + 'a saved "Queue:" Trend choice lands in Queue health on that metric, once (the Trend chart falls back to Answered and the fix is saved)',
      heal.open && (heal.row === null || heal.row === 'true') && heal.trendMetric === 'answered' && heal.qhMetric === 'violations'
        && /^Violations by queue/.test(heal.title) && heal.savedTrend === 'answered',
      JSON.stringify(heal));
  }

  // F-b: the Daily view of By agent.
  // TT-1: the admin's Team row opens the chart on Team total, so both roles pick By agent.
  if (role === 'admin') await click('#ins-brief .ins-brief-row[data-brief-key="agents"]');
  else { await page.evaluate(() => { document.getElementById('ins-trend-fold').open = true; }); await page.waitForTimeout(800); }
  await click('#ins-trend-scope .seg-btn[data-scope="agent"]');
  const before = await page.evaluate(() => {
    const d = document.querySelector('#ins-trend-view-toggle .seg-btn[data-view="daily"]');
    const t = document.getElementById('ins-trend-view-toggle');
    return { shown: !!t && t.offsetParent !== null, dailyOff: !d || d.disabled };
  });
  await click('#ins-trend-view-toggle .seg-btn[data-view="daily"]');
  const dly = await page.evaluate(() => {
    const ch = (window.Chart && Chart.getChart) ? Chart.getChart('ins-trend-chart') : null;
    const sets = ch ? ch.data.datasets : [];
    const want = (window.__HARNESS_PAYLOADS__ && window.__HARNESS_PAYLOADS__.insights && window.__HARNESS_PAYLOADS__.insights.trendDaily.labels.length) || 0;
    return { pts: ch ? ch.data.labels.length : 0, want: want, width: ch ? ch.width : 0,
      agentLines: sets.filter((d) => d._agent).length, ref: sets.filter((d) => d._ref).length,
      header: (document.getElementById('ins-trend-header') || {}).textContent || '',
      label: (document.getElementById('ins-trend-chart') || { getAttribute: function () { return ''; } }).getAttribute('aria-label') };
  });
  record(tag + 'By agent has a Daily view on a 30-day window: one line per agent across the window\'s days, plus the reference',
    before.shown && !before.dailyOff && dly.width > 0 && dly.pts > 1 && (!dly.want || dly.pts === dly.want)
      && dly.agentLines >= 2 && dly.ref === 1 && /^Daily trend by agent/.test(dly.header) && /day by day/.test(dly.label),
    JSON.stringify({ before: before, daily: dly }));
  await click('#ins-trend-view-toggle .seg-btn[data-view="monthly"]');

  // F-a: the card link inside the brief (admin) / at home (manager).
  await click('#ins-cards-view-toggle .seg-btn[data-view="cards"]');
  const link = await page.evaluate(() => {
    const l = document.querySelector('.ins-card-ir-link');
    if (!l) return { link: false };
    window.__irBefore = window.__HARNESS__.calls.filter((c) => c.fn === 'getIndividualReport').length;
    const out = { link: true, inBrief: !!l.closest('#ins-brief'), visible: l.offsetParent !== null };
    l.click();
    return out;
  });
  await page.waitForTimeout(1500);
  const ir = await page.evaluate(() => ({
    calls: window.__HARNESS__.calls.filter((c) => c.fn === 'getIndividualReport').length - (window.__irBefore || 0),
  }));
  record(tag + 'an agent card\'s Individual Report link works' + (role === 'admin' ? ' while the brief holds the Agents section' : ' in the Agents section'),
    link.link && link.visible && (role !== 'admin' || link.inBrief) && ir.calls >= 1, JSON.stringify({ link: link, ir: ir }));
  record(tag + 'no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

async function ytdBootPass(browser, role) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e && e.message ? e.message : e)));
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
    localStorage.setItem('cdr.ov.chartrange', 'ytd');
  });
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '.html'));
  await page.waitForTimeout(3500);
  const tag = role + ': YTD range restored at boot';
  const s = await page.evaluate(() => {
    const calls = (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getOverviewChartTrend').length;
    const ch = (window.Chart && Chart.getChart) ? Chart.getChart('ov-trend-chart') : null;
    const btn = document.querySelector('#ov-chart-range .ov-range-btn[data-range="ytd"]');
    return { calls: calls, labels: ch ? ch.data.labels.length : -1,
             active: !!btn && btn.classList.contains('active') };
  });
  const want = await page.evaluate((r) => {
    const p = window.__HARNESS_PAYLOADS__ ? window.__HARNESS_PAYLOADS__[r] : null;
    return p ? (p.trendLabels || []).length : null;
  }, role === 'admin' ? 'ovytd-admin' : 'ovytd-manager');
  record(tag + ': the YTD series is fetched once', s.calls === 1, JSON.stringify(s));
  record(tag + ': the chart draws the YTD labels, not the 90-day fallback, under the lit button',
    s.active && s.labels > 0 && s.labels === want, JSON.stringify(s) + ' want=' + want);
  record(tag + ': no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

// CCX-2 (broad-scan 2026-11-09): a deep link that lands on the dept page
// loads it ONCE, for the linked window. It used to dispatch before the boot
// latest-date read answered: the page loaded for the provisional window ending
// today, again for the link's window, and a third time when the dates landed --
// 13-22 requests, several of them identical, one a full report nobody saw.
// CCX-8: a link whose dates are mangled runs over the page's own window instead
// of stranding Insights on its "Pick a start and end date" form.
function isoDaysAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
async function deepLinkBoot(browser, role, hash) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e && e.message ? e.message : e)));
  await page.addInitScript((h) => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
    window.__HARNESS_HASH__ = h;
  }, hash);
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '.html'));
  await page.waitForTimeout(4500);
  const s = await page.evaluate(() => {
    const WATCH = { getDepartmentSummary: 1, getInsightsReportInit: 1, getInsightsReport: 1, getMissedCallsSlice: 1, getMissedCallsReport: 1 };
    const seen = {}, dups = [], list = [];
    (window.__HARNESS__.calls || []).forEach((c) => {
      if (!WATCH[c.fn]) return;
      const a = c.args[0] || {};
      const k = c.fn + ' ' + JSON.stringify(a);
      if (seen[k]) dups.push(k.slice(0, 120));
      seen[k] = true;
      list.push({ fn: c.fn, from: a.from || '', to: a.to || '', dept: a.department || '' });
    });
    return { dups: dups, list: list, page: document.body.getAttribute('data-page'),
             from: document.getElementById('from-date').value, to: document.getElementById('to-date').value };
  });
  await page.close();
  return { s: s, errors: errors };
}
async function deepLinkPass(browser, role) {
  const today = isoDaysAgo(0), from = isoDaysAgo(33), to = isoDaysAgo(4);
  let r = await deepLinkBoot(browser, role, '/report/insights?from=' + from + '&to=' + to + '&dept=CSR');
  let tag = role + ': an Insights deep link';
  const reports = r.s.list.filter((c) => c.fn === 'getInsightsReport');
  record(tag + ' lands on the dept page with the linked window', r.s.page === 'dept' && r.s.from === from && r.s.to === to,
    JSON.stringify({ page: r.s.page, from: r.s.from, to: r.s.to }));
  record(tag + ' sends no request twice', r.s.dups.length === 0, r.s.dups.join(' | '));
  record(tag + ' runs ONE report, for the linked window',
    reports.length === 1 && reports[0].from === from && reports[0].to === to && reports[0].dept === 'CSR', JSON.stringify(reports));
  const early = r.s.list.filter((c) => c.to === today);
  record(tag + ' never loads the provisional window ending today', early.length === 0, JSON.stringify(early));
  record(tag + ': no page errors', r.errors.length === 0, r.errors.slice(0, 3).join(' | '));

  r = await deepLinkBoot(browser, role, '/dept?dept=CSR');
  tag = role + ': a department deep link';
  record(tag + ' sends no request twice and never loads the provisional window',
    r.s.page === 'dept' && r.s.dups.length === 0 && !r.s.list.some((c) => c.to === today),
    JSON.stringify({ page: r.s.page, dups: r.s.dups }));

  r = await deepLinkBoot(browser, role, '/report/insights?from=2026-13-45&to=garbage');
  tag = role + ': an Insights link with mangled dates';
  const rep2 = r.s.list.filter((c) => c.fn === 'getInsightsReport');
  record(tag + ' runs over the page\'s own window instead of stopping at the form',
    r.s.page === 'dept' && /^\d{4}-\d{2}-\d{2}$/.test(r.s.from) && rep2.length === 1 && rep2[0].from === r.s.from,
    JSON.stringify({ from: r.s.from, to: r.s.to, reports: rep2 }));
}

// Step 2 #6 (owner 2026-10-16): the Overview chart opens with a MANAGER's
// default highlight -- the Company line (released to managers as the line
// only) + their own dept, every other line greyed, the y-axis NOT zoomed --
// and an admin keeps every line. Read off the live Chart.js instance.
async function ovDefaultPinsPass(browser, role) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e && e.message ? e.message : e)));
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
  });
  await page.goto('file://' + path.join(__dirname, 'site', 'index-' + role + '.html'));
  await page.waitForTimeout(3500);
  const s = await page.evaluate(() => {
    const ch = (window.Chart && Chart.getChart) ? Chart.getChart('ov-trend-chart') : null;
    if (!ch) return { chart: false };
    const y = ch.options.scales.y, o = ch._origYAxis || {};
    return {
      chart: true,
      pins: Object.keys(ch._spotlightPins || {}).sort(),
      isDefault: !!ch._spotlightDefaultPins,
      hasCompany: ch.data.datasets.some((d) => d.label === 'Company'),
      dimmed: ch.data.datasets.filter((d) => d.borderColor !== d._origBorder).length,
      lines: ch.data.datasets.length,
      axisNatural: y.min === o.min && y.max === o.max,
    };
  });
  const want = await page.evaluate(() => {
    const p = window.__HARNESS_PAYLOADS__ ? window.__HARNESS_PAYLOADS__['ov-manager'] : null;
    return p ? (p.viewerDept || null) : null;
  });
  const tag = role + ': Overview chart default highlight';
  if (role === 'admin') {
    record(tag + ': an admin keeps every line (no default highlight)',
      s.chart && s.pins.length === 0 && !s.isDefault, JSON.stringify(s));
  } else {
    record(tag + ': a manager gets the Company line (the line only, no company figures)',
      s.chart && s.hasCompany, JSON.stringify(s));
    record(tag + ': it opens on Company + the manager\'s own dept, other lines greyed',
      s.isDefault && s.pins.length === 2 && s.pins.indexOf('Company') !== -1 && s.pins.indexOf(want) !== -1 && s.dimmed > 0,
      JSON.stringify(s) + ' want dept=' + want);
    record(tag + ': the default does not zoom the y-axis', s.axisNatural, JSON.stringify(s));
  }
  record(tag + ': no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

// CL-23: browser Back / Forward through google.script.history. A FRESH boot
// (clean history stack), the recording mock in build-harness.js, and the
// app's own change handler -- the mock calls it exactly as a popstate would.
// The owner still walks this in two real browsers before release (S54): the
// mock proves the app's half, not the browser's.
async function historyPass(browser, role) {
  const { page, errors } = await bootPage(browser, role);
  const tag = role + ': history';
  const state = () => page.evaluate(() => {
    const H = window.__HARNESS__;
    const cur = document.querySelector('[data-route][aria-current="page"]');
    const ir = document.getElementById('individual-modal');
    return { hashes: H.historyHashes(), index: H.history.index, pushes: H.history.pushes,
             handler: !!H.history.handler, page: document.body.getAttribute('data-page'),
             current: cur ? cur.getAttribute('data-route') : null,
             irOpen: !!ir && getComputedStyle(ir).display !== 'none' };
  });
  const back = async () => { await page.evaluate(() => window.__HARNESS__.historyBack()); await page.waitForTimeout(1500); };
  const fwd = async () => { await page.evaluate(() => window.__HARNESS__.historyForward()); await page.waitForTimeout(1500); };

  let s = await state();
  record(tag + ': a change handler is registered and the landing pushes nothing',
    s.handler && s.pushes === 0, JSON.stringify(s));
  await page.click('#my-dept-btn');
  await page.waitForTimeout(3500);
  await page.click('#escalations-btn');
  await page.waitForTimeout(1800);
  s = await state();
  record(tag + ': each page change pushes ONE entry named by its route',
    JSON.stringify(s.hashes) === JSON.stringify(['', '/dept', '/escalations']), JSON.stringify(s.hashes));
  await back();
  s = await state();
  record(tag + ': Back returns to My Department without pushing',
    s.page === 'dept' && s.current === '/dept' && s.pushes === 2, JSON.stringify(s));
  await back();
  s = await state();
  record(tag + ': Back again lands on the Overview', s.page === 'overview' && s.current === '/overview'
    && s.pushes === 2, JSON.stringify(s));
  await fwd();
  s = await state();
  record(tag + ': Forward goes to My Department again', s.page === 'dept' && s.pushes === 2, JSON.stringify(s));

  if (role === 'admin') {
    await page.click('#reports-menu-btn');
    await page.waitForTimeout(400);
    await page.click('#individual-report-btn');
    await page.waitForTimeout(2500);
    s = await state();
    record(tag + ': opening a routed modal pushes its route (the forward entry is replaced)',
      s.irOpen && JSON.stringify(s.hashes) === JSON.stringify(['', '/dept', '/report/individual']), JSON.stringify(s));
    await back();
    s = await state();
    record(tag + ': Back closes the modal and stays on the page under it, without pushing',
      !s.irOpen && s.page === 'dept' && s.current === '/dept' && s.pushes === 3, JSON.stringify(s));
    await fwd();
    s = await state();
    record(tag + ': Forward reopens the modal', s.irOpen && s.current === '/report/individual' && s.pushes === 3,
      JSON.stringify(s));
    await page.click('#individual-modal .modal-close');
    await page.waitForTimeout(800);
    s = await state();
    record(tag + ': closing the modal is a navigation -- one entry for the page under it',
      !s.irOpen && s.hashes[s.hashes.length - 1] === '/dept' && s.pushes === 4, JSON.stringify(s));
  } else {
    // F11: an admin-only route in history is a no-op for a manager.
    await page.evaluate(() => window.__HARNESS__.history.handler({ state: null, location: { hash: '/admin/health', parameter: {} } }));
    await page.waitForTimeout(800);
    const healthOpen = await page.evaluate(() => {
      const m = document.getElementById('health-modal');
      return !!m && getComputedStyle(m).display !== 'none';
    });
    s = await state();
    record(tag + ': an admin-only route from history stays closed for a manager',
      !healthOpen && s.page === 'dept', JSON.stringify(s));
  }
  const unmocked = await page.evaluate(() => (window.__HARNESS__ || {}).unmocked || []);
  const unexpected = unmocked.filter((n) => !UNMOCKED_OK.has(n));
  record(tag + ': no unexpected unmocked RPCs', unexpected.length === 0, Array.from(new Set(unexpected)).join(', '));
  const realErrors = errors.filter((e) => !/favicon|Failed to load resource|ERR_FILE_NOT_FOUND/i.test(e));
  record(tag + ': no page/console errors', realErrors.length === 0,
    Array.from(new Set(realErrors)).slice(0, 4).join(' | '));
  await page.close();
}

async function overflowMeasurable(page) {
  return page.evaluate(() => {
    const clipping = (el) => /hidden|clip/.test(getComputedStyle(el).overflowX);
    return !clipping(document.documentElement) && !clipping(document.body);
  });
}

async function wideOffenders(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = [];
    document.querySelectorAll('body *').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width || r.right <= vw + 1 || getComputedStyle(el).position === 'fixed') return;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return;   // contained
      }
      out.push((el.id ? '#' + el.id : el.tagName.toLowerCase() + '.' + String(el.className).split(' ')[0])
        + '@' + Math.round(r.right) + 'px');
    });
    return out.slice(0, 6);
  });
}

/**
 * R31: VISIBLE ERROR TONE on a healthy render.
 *
 * The gate's blind spot, found the expensive way. It asserts page/console
 * ERRORS, blank canvases and horizontal overflow -- none of which can see a
 * correctly-rendered element carrying the WRONG TONE. R30 wired a routine
 * window correction through irSetFormError, whose element is
 * `class="status status-error"`, so every ordinary Individual Report open
 * rendered a RED banner; the report ran fine, the page threw nothing, every
 * canvas drew, and the gate passed it straight through to main.
 *
 * The property: on a healthy render with nothing induced to fail, NO
 * error-toned status element is visible. `.status-error` is the app's one
 * explicit error tone (styles.html: --bad background/foreground/border), so a
 * visible one is either a real failure the driver should be reporting anyway,
 * or a non-error wearing the error's clothes. Both are findings.
 *
 * Returns the offenders' text so a failure names WHAT is red, not just that
 * something is.
 */
async function visibleErrorTones(page) {
  return page.evaluate(() => {
    const out = [];
    document.querySelectorAll('.status-error').forEach((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const shown = r.width > 0 && r.height > 0
        && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
      if (!shown) return;
      out.push((el.id || el.className || 'unknown') + ': '
        + (el.textContent || '').trim().slice(0, 80));
    });
    return out;
  });
}

// SPEED-2: an optional role argument limits the run to that role's shard.
const ALL_ROLES = ['admin', 'manager'];
const ROLE_ARG = process.argv[2];
if (ROLE_ARG && ALL_ROLES.indexOf(ROLE_ARG) < 0) {
  console.error('drive-smoke: unknown role "' + ROLE_ARG + '" (expected one of: ' + ALL_ROLES.join(', ') + ')');
  process.exit(2);
}
const ROLES = ROLE_ARG ? [ROLE_ARG] : ALL_ROLES;

// IRD-1: the Individual Report's Direct calls section -- the one-agent form,
// then two agents, then a failed load. Everything is compared with the payload
// the real server code built.
async function irDirectChecks(page, role, record) {
  const one = require('./payloads/ir-direct-one.json'), two = require('./payloads/ir-direct-two.json');
  const num = (n) => Number(n).toLocaleString('en-US');
  const read = () => page.evaluate(() => {
    const sec = document.querySelector('#ir-direct'), t = (el) => (el ? el.textContent.trim().replace(/\s+/g, ' ') : '');
    const drew = (id) => { const c = document.getElementById(id); if (!c || !c.width) return null;
      return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v > 0); };
    const tbl = (k) => Array.from(sec.querySelectorAll('table[data-ird="' + k + '"] tbody tr')).map((r) => Array.from(r.children).map(t));
    return { state: sec.getAttribute('data-state'), shown: sec.offsetHeight > 0, text: t(sec), notes: t(sec.querySelector('.ir-direct-notes')),
      totals: tbl('totals'), compare: tbl('compare'), who: tbl('who').length, months: tbl('months').length, calls: tbl('calls').length,
      n: t(sec.querySelector('.ir-direct-n')), listOpen: !!sec.querySelector('.ir-direct-calls[open]'),
      charts: ['int', 'ext', 'hour', 'cmp'].map((k) => drew('ir-direct-' + k + '-chart')),
      asked: window.__HARNESS__.calls.filter((c) => c.fn === 'getIndividualDirect').length,
      wide: sec.scrollWidth > sec.clientWidth + 1 };
  });
  await page.waitForTimeout(700);
  const a = await read(), ag = one.agents[0];
  record(role + ': IRD-1 -- one agent shows direct totals by colleagues, outside callers and all, as the server sent them',
    a.state === 'ok' && a.shown && a.totals.length === 3 && [ag.int, ag.ext, ag.all].every((s, i) =>
      a.totals[i][1] === num(s.answered) && a.totals[i][2] === num(s.missed) && a.totals[i][3] === num(s.busy) && a.totals[i][4] === s.rate + '%'),
    JSON.stringify(a.totals));
  record(role + ': IRD-1 -- the two monthly charts and the time-of-day chart draw, with the monthly figures as a table',
    a.charts[0] && a.charts[1] && a.charts[2] && a.charts[3] === null && a.months === one.months.length && !a.wide, JSON.stringify([a.charts, a.months, a.wide]));
  record(role + ': IRD-1 -- it says when records start, which workday is missing and where the call list begins',
    /Direct call records start on|1 workday has no direct call records/.test(a.notes) && /Call-by-call records start on/.test(a.text)
      && /newest 300 of 412 calls/.test(a.text) && /33 of these were outside work hours/.test(a.text), a.notes);
  record(role + ': IRD-1 -- the call list starts closed, and one report asks for the section once', !a.listOpen && a.asked === 1, 'asked=' + a.asked);
  await page.evaluate(() => { document.querySelector('#ir-direct .ir-direct-calls summary').click(); });
  await page.selectOption('#ir-direct [data-ird-filter="outcome"]', 'busy');
  const busy = one.calls.rows.filter((r) => r.outcome === 'missed_busy').length;
  const f = await read();
  await page.click('#ir-direct [data-ird-who]');
  const w = await read();
  record(role + ': IRD-1 -- the outcome filter narrows the list and says so; all colleagues can be shown',
    a.calls === 300 && f.calls === busy && f.n === 'showing ' + busy + ' of 300' && a.who === 8 && w.who === one.calls.colleagues.length,
    JSON.stringify([a.calls, f.calls, busy, f.n, a.who, w.who]));
  // Two agents: the comparison form, and the shared legend drives its chart.
  const pickTwo = async () => {
    await page.click('#ir-back-btn');
    await page.waitForTimeout(400);
    await page.evaluate(() => { const b = Array.from(document.querySelectorAll('#ir-agent-list input[type=checkbox]')).filter((x) => !x.checked)[0]; if (b) b.click(); });
    await page.click('#ir-generate-btn');
    await page.waitForTimeout(2200);
  };
  await pickTwo();
  const b = await read();
  record(role + ': IRD-1 -- two agents show one row each and one chart, and no call list',
    b.state === 'ok' && b.compare.length === 2 && b.compare.every((r, i) => r[0] === two.agents[i].name && r[1] === num(two.agents[i].int.answered) && r[7] === two.agents[i].all.rate + '%')
      && b.charts[3] === true && b.charts[0] === null && b.calls === 0 && /Pick one agent/.test(b.text), JSON.stringify([b.compare, b.charts]));
  // A failed load says so, and Try again recovers. Two failures: the cached
  // paint and its fresh twin each ask when the first ask failed.
  await page.evaluate(() => { window.__HARNESS__.failOnce = { getIndividualDirect: 2 }; });
  await page.click('#ir-back-btn');
  await page.waitForTimeout(400);
  await page.evaluate(() => { const c = document.querySelectorAll('#ir-agent-list input:checked'); c[c.length - 1].click(); });
  await page.click('#ir-generate-btn');
  await page.waitForTimeout(2200);
  const bad = await read();
  await page.evaluate(() => { window.__HARNESS__.failOnce = {}; });
  await page.click('#ir-direct [data-ird-retry]');
  await page.waitForTimeout(900);
  const ok = await read();
  record(role + ': IRD-1 -- a failed load says so without zeros, and Try again brings it back',
    bad.state === 'error' && /could not be loaded/.test(bad.text) && bad.totals.length === 0 && ok.state === 'ok' && ok.totals.length === 3,
    JSON.stringify([bad.state, ok.state]));
}

(async () => {
  const browser = await chromium.launch(launchOptions());

  for (const role of ROLES) {
    const { page, errors } = await bootPage(browser, role);

    // Visit every page the role can reach; each is a fresh render pass.
    // N1: the lens switcher is REMOVED -- the Insights section renders OPEN
    // inline on the dept page and generates with it, so the dept step's
    // longer wait covers the Insights render too (its canvases sit inside
    // the open <details> and are checked by blankCanvases below).
    const navs = [['overview', '#overview-btn'], ['dept', '#my-dept-btn'],
                  ['escalations', '#escalations-btn']];
    for (const [name, sel] of navs) {
      const btn = page.locator(sel);
      if (!(await btn.count())) { record(role + ': ' + name + ' tab present', false, sel + ' missing'); continue; }
      await btn.click();
      await page.waitForTimeout(name === 'dept' ? 5000 : 2200);
      if (name === 'dept') {
        // Step 3: the admin's agents chart starts COLLAPSED in its brief row;
        // open it so the drawn-canvas floor still measures that chart.
        await openInsSection(page, 'ins-agents-fold');
        await page.waitForTimeout(1200);
      }

      const blanks = await blankCanvases(page);
      record(role + '/' + name + ': no blank chart canvases', blanks.length === 0, blanks.join(', '));
      // T-9: the check above passes vacuously when nothing rendered; this one
      // cannot.
      const drawn = await drawnCanvasCount(page);
      record(role + '/' + name + ': at least ' + MIN_DRAWN[name] + ' chart canvas(es) actually drew',
        drawn >= MIN_DRAWN[name], 'drawn=' + drawn);

      const overflow = await horizontalOverflow(page);
      record(role + '/' + name + ': no horizontal page overflow', overflow <= 0, 'scrollWidth-clientWidth=' + overflow);

      // R31: nothing on a healthy page should be wearing the error tone.
      const reds = await visibleErrorTones(page);
      record(role + '/' + name + ': no error-toned status is visible',
        reds.length === 0, reds.join(' | '));
    }

    // R31: the INDIVIDUAL REPORT modal, opened solely so the error-tone probe
    // can see it. No driver opened it before -- drive-admin covers the six
    // ADMIN modals and IR is not one of them -- which is exactly why the red
    // banner R30 put on every ordinary IR open reached main unseen. A tone
    // check that never visits the surface it was written for is theatre, so
    // the visit is part of the fix.
    //
    // ADMIN ONLY, and that is a property of the markup, not a shortcut: the
    // button lives in #reports-menu-list, whose enclosing .header-menu carries
    // data-admin-only and is display:none for everyone else (the attribute is
    // cleared at init for admins). A manager reaches IR by other routes; there
    // is no header path to assert for them, so this skips rather than invent
    // one.
    //
    // It is MENU-GATED, which the first cut of this block got wrong: it
    // guarded on locator.count() -- existence -- then clicked, and Playwright
    // retried a hidden button for 30s and killed the driver. Existence is not
    // visibility. Open the menu first, and gate on isVisible().
    //
    // Button + modal ids come from the ROUTER TABLE in script-4-nav.html
    // ('/report/individual'), which is the authority -- drive-phase3.js
    // guessing an id is how it spent months probing a modal that does not
    // exist.
    if (role === 'admin') {
      const menuBtn = page.locator('#reports-menu-btn');
      if (await menuBtn.count() && await menuBtn.isVisible()) {
        await menuBtn.click();
        await page.waitForTimeout(400);
        const irBtn = page.locator('#individual-report-btn');
        if (await irBtn.count() && await irBtn.isVisible()) {
          await irBtn.click();
          await page.waitForTimeout(3500);
          const irOpen = await page.evaluate(() => {
            const m = document.querySelector('#individual-modal');
            return !!m && getComputedStyle(m).display !== 'none';
          });
          record(role + ': the Individual Report modal opens', irOpen, 'open=' + irOpen);

          // GENERATE, don't just open. A direct open shows the SETUP FORM --
          // `if (irPendingAutoRun_) showIrDrillLoading_(); else showIrForm()`
          // -- and runIrReport(), where the R30 clamp lives, fires on Generate.
          //
          // HONEST SCOPE, measured rather than assumed: this does NOT pin the
          // R30 red-note regression, because that note is not VISIBLE. Probing
          // the real page with the bug restored shows the clamp firing
          // correctly (to 2026-09-02 -> 2026-09-01) and the note set with
          // `status status-error` -- but the element sits inside
          // #individual-form, which the results replace, so it measures 0x0.
          // Both mutation runs passed for that reason, and passing was CORRECT.
          // What this asserts is the real property -- nothing red is visible on
          // a healthy render -- plus the first automated coverage of the IR
          // generate path, which no driver had. Do not read a green here as
          // proof that IR's tones are right; read it as proof that nothing red
          // reaches the screen.
          await page.waitForTimeout(2500);              // roster load
          const picked = await page.evaluate(() => {
            const box = document.querySelector('#ir-agent-list input[type=checkbox]');
            if (!box) return false;
            box.click();                                 // enables #ir-generate-btn
            return true;
          });
          if (picked) {
            const gen = page.locator('#ir-generate-btn');
            const genOn = await gen.count() && await gen.isVisible() && await gen.isEnabled();
            if (genOn) {
              await gen.click();
              await page.waitForTimeout(4000);
              // THE REGRESSION PIN: a generated report must not paint an
              // error. IR's window is clamped here (R30); a correction is not
              // a failure and must not wear the error tone.
              const irReds = await visibleErrorTones(page);
              record(role + ': generating an Individual Report shows no error tone',
                irReds.length === 0, irReds.join(' | '));
              // T-9: the generated report must DRAW at least one chart inside
              // the modal (blankCanvases alone cannot tell "drew" from "never
              // created").
              const irDrawn = await drawnCanvasCount(page, '#individual-modal');
              record(role + ': the generated Individual Report drew at least one chart canvas',
                irDrawn >= 1, 'drawn=' + irDrawn);
              // #81: the fixture's exception day sits in IR's window, so the
              // report must SAY it left the day out.
              const irExc = await page.evaluate(() => { const el = document.querySelector('#individual-results > .exc-note');
                return el && getComputedStyle(el).display !== 'none' ? el.textContent : ''; });
              record(role + ': the generated Individual Report says which exception day it left out', /8x8 outage/.test(irExc), irExc);
              // P8 (#94): the three count tiles compare per credited day --
              // the agent's own "/ day" line, the team's, and no figure cut
              // off by the tile's ellipsis; the two rate tiles are as before.
              const irP = require('./payloads/ir-report.json');
              const irTiles = await page.evaluate(() => {
                const c = document.querySelector('#individual-modal .ir-summary-card');
                if (!c) return null;
                return {
                  name: ((c.querySelector('.ir-summary-title') || {}).textContent || ''),
                  tiles: Array.from(c.querySelectorAll('.ds-kpi')).map((t) => ({
                    per: ((t.querySelector('.ds-kpi__perday') || {}).textContent || ''),
                    team: ((t.querySelector('.ds-kpi__compare .ds-kpi__team') || {}).textContent || ''),
                    cut: (function (el) { return !!el && el.scrollWidth > el.clientWidth + 1; })(t.querySelector('.ds-kpi__compare .ds-kpi__team')),
                    value: ((t.querySelector('.ds-kpi__value') || {}).textContent || ''),
                  })),
                };
              });
              const irCard = irTiles ? irP.summaryData.filter((s) => irTiles.name.indexOf(s.name) === 0)[0] : null;
              const tp = irP.teamAvg.perDay;
              record(role + ': P8 -- the IR count tiles read "<agent> / day" against "Team <x> / day", totals unchanged, nothing cut off',
                !!irCard && irTiles.tiles.length === 5
                  && ['rung', 'answered', 'missed'].every((k, i) =>
                    irTiles.tiles[i].per === irCard.perDay[k].toFixed(1) + ' / day'
                    && irTiles.tiles[i].team === 'Team ' + tp[k].toFixed(1) + ' / day'
                    && irTiles.tiles[i].value === String(irCard.stats[k]) && !irTiles.tiles[i].cut)
                  && irTiles.tiles[3].per === '' && irTiles.tiles[4].per === ''
                  && !irTiles.tiles[3].cut && !irTiles.tiles[4].cut   // IRV-4
                  && /per day worked/.test(irTiles.name) && irTiles.name.indexOf(irCard.days.active + ' days with calls') !== -1,
                JSON.stringify(irTiles));
              await irDirectChecks(page, role, record);   // IRD-1
            } else {
              record(role + ': the IR Generate button enables after picking an agent',
                false, 'still disabled/hidden -- the tone check cannot run');
            }
          } else {
            record(role + ': the IR agent picker offers a selectable agent',
              false, 'no checkbox in #ir-agent-list -- the tone check cannot run');
          }
          await page.keyboard.press('Escape');
          await page.waitForTimeout(600);
        } else {
          record(role + ': the Individual Report item is reachable from Reports',
            false, '#individual-report-btn not visible after opening the menu');
        }
      } else {
        record(role + ': the Reports menu is present for an admin', false,
          '#reports-menu-btn not visible');
      }
    }

    // R16e (owner round): the My Department totals label and the Insights
    // header/queue-health surfaces. All read-only assertions on the dept page.
    {
      await page.click('#my-dept-btn');
      await page.waitForTimeout(5000);
      // 1. The roster/crossover caption moved OUT of the visible label into a
      //    tooltip -- but it must NOT be lost (an unexplained shortfall between
      //    the subtotals and the grand total reads as a bug), so assert BOTH:
      //    the label is bare AND the explanation is still on the cell.
      const totalCell = page.locator('#agents-tfoot td').first();
      if (await totalCell.count()) {
        const txt = (await totalCell.textContent() || '').trim();
        const title = await totalCell.getAttribute('title');
        record(role + ': totals label is bare "Total"', txt === 'Total', 'text=' + txt);
        record(role + ': totals caption survives as a tooltip',
          !!title && /roster only/i.test(title), 'title=' + title);
      }
      // 2. Views is hidden for everyone, and Insights has no comparison
      //    control (CA-2: always the preceding period).
      const viewsShown = await page.locator('#ins-views-btn').isVisible().catch(() => false);
      record(role + ': Insights Views button is hidden', !viewsShown, 'visible=' + viewsShown);
      const cmpCtl = await page.locator('#ins-compare-select, #ins-compare-tools, #ins-edit-selection-btn').count();
      record(role + ': Insights has no comparison control (CA-2)', cmpCtl === 0, 'count=' + cmpCtl);
      // 3. Queue health: Avg answer + Longest wait are CARDS now, and the
      //    muted secondary strip they came from is empty for the dept total.
      const qhOn = await page.evaluate(() => { const f = document.getElementById('ins-qh-fold'); return !!f && f.style.display !== 'none'; });
      if (qhOn) {
        await openInsSection(page, 'ins-qh-fold');
        await page.waitForTimeout(400);
        const labels = await page.$$eval('#ins-qh-tiles .ds-kpi__label',
          function (ns) { return ns.map(function (n) { return n.textContent.trim(); }); });
        record(role + ': queue-health promotes Avg answer + Longest wait to cards',
          labels.indexOf('Avg answer') >= 0 && labels.indexOf('Longest wait') >= 0, labels.join(' | '));
        const secTxt = await page.locator('#ins-qh-secondary').textContent().catch(() => '');
        record(role + ': the dept-total secondary strip is retired',
          (secTxt || '').trim() === '', 'strip="' + (secTxt || '').trim() + '"');
      }
    }

    // R17b: the second sticky side panel (Team Rings Data) + the layout move
    // that lets it ride the whole page. Four load-bearing properties: the
    // panel renders (KPI pair + condensed rows with tallies + full-name
    // hover), the Insights region now lives INSIDE the dept-layout main
    // column (the aside's sticky context), and the two Insights card sets it
    // replaces are hidden.
    {
      await page.click('#my-dept-btn');
      await page.waitForTimeout(4000);
      const trp = await page.evaluate(function () {
        const panel = document.getElementById('dept-team-rings');
        const first = panel ? panel.querySelector('tr.trp-row') : null;
        return {
          visible: !!panel && panel.style.display !== 'none',
          tiles: panel ? panel.querySelectorAll('.ds-kpi').length : 0,
          rows: panel ? panel.querySelectorAll('tr.trp-row').length : 0,
          tallies: panel ? panel.querySelectorAll('.trp-tally').length : 0,
          fullNameHover: first ? /—/.test(first.getAttribute('title') || '') : false,
          regionInMain: !!document.querySelector('.dept-main #dept-insights-region'),
          kpiRowHidden: getComputedStyle(document.getElementById('ins-kpi-row')).display === 'none',
          qhCardsHidden: getComputedStyle(document.querySelector('.ins-qh-left')).display === 'none',
        };
      });
      record(role + ': Team Rings panel renders (tiles + rows + tallies + hover names)',
        trp.visible && trp.tiles >= 1 && trp.rows >= 3 && trp.tallies >= 1 && trp.fullNameHover,
        JSON.stringify(trp));
      record(role + ': Insights region rides the dept-layout main column',
        trp.regionInMain, 'regionInMain=' + trp.regionInMain);
      record(role + ': the replaced Insights card sets are hidden',
        trp.kpiRowHidden && trp.qhCardsHidden,
        'kpiRow=' + trp.kpiRowHidden + ' qhCards=' + trp.qhCardsHidden);

      // R18 (item 1): the panel's Range / Yesterday / MTD toggle. Range is the
      // page's own window and must stay the default -- it is the only period
      // whose figures reconcile with the agent table. MTD fetches a DIFFERENT
      // window through the same endpoint, so the assertion is that the numbers
      // actually move AND that the date chip names the period: an unlabelled
      // span beside a table built from another window reads as a bug.
      const trpRead = () => page.evaluate(() => {
        const tiles = document.querySelector('#trp-tiles .ds-kpi__foot');
        return {
          date: (document.getElementById('trp-date') || {}).textContent || '',
          active: Array.from(document.querySelectorAll('#trp-period .dept-qcd-period-btn'))
            .filter((b) => b.classList.contains('active'))
            .map((b) => b.getAttribute('data-trp-period')).join(','),
          rings: tiles ? tiles.textContent : '',
          rows: document.querySelectorAll('#trp-tbody tr.trp-row').length,
        };
      });
      // In-page clicks, not page.click: the panel rides a sticky aside and
      // can sit under the frost overlay, so Playwright's actionability wait
      // times out where a dispatched click is exactly what a user's is.
      const trpPick = (p) => page.evaluate((sel) => {
        const b = document.querySelector('#trp-period [data-trp-period="' + sel + '"]');
        if (b) b.click();
      }, p);
      const trpRange = await trpRead();
      await trpPick('mtd');
      await page.waitForTimeout(1800);
      const trpMtd = await trpRead();
      await trpPick('range');
      await page.waitForTimeout(1500);
      const trpBack = await trpRead();
      record(role + ': the Team Rings panel defaults to Range (reconciles with the table)',
        trpRange.active === 'range' && !/MTD|latest day/.test(trpRange.date),
        JSON.stringify(trpRange));
      // The MTD window is `latest.slice(0,8) + '01' .. latest`, and gen-payloads
      // derives `latest` from the wall clock, so what MTD ADDS to the page's
      // default single-day window (INV-43) depends on the calendar: nothing on
      // the 1st (the windows coincide -- failed CI 2026-09-02), only weekend days
      // when the month opens on one, and the fixture has rows on WEEKDAYS only.
      // So the property that actually holds is: the figures move exactly when the
      // MTD span adds a fixture weekday the Range span lacks. Read both spans off
      // the chip and count those days, rather than asserting "different" blindly
      // (the 2026-09-03 failure -- the mock was serving the wrong fixture too;
      // see build-harness's exact-window route).
      const trpSpan = (d) => String(d || '').replace(/\s*·.*$/, '').trim();
      const trpBounds = (span) => {
        const m = span.match(/\d{4}-\d{2}-\d{2}/g) || [];
        return { from: m[0] || '', to: m[m.length - 1] || m[0] || '' };
      };
      const trpAddedWeekdays = (mtdSpan, rangeSpan) => {
        const a = trpBounds(mtdSpan), b = trpBounds(rangeSpan);
        if (!a.from || !b.from) return -1;
        let n = 0;
        for (let d = new Date(a.from + 'T12:00:00'); d.toISOString().slice(0, 10) < b.from;
             d.setDate(d.getDate() + 1)) {
          if (d.getDay() !== 0 && d.getDay() !== 6) n++;
        }
        return n;
      };
      const rangeSpan = trpSpan(trpRange.date), mtdSpan = trpSpan(trpMtd.date);
      const sameWindow = mtdSpan === rangeSpan;
      const addedWeekdays = sameWindow ? 0 : trpAddedWeekdays(mtdSpan, rangeSpan);
      record(role + ': switching to MTD loads a DIFFERENT window and says so',
        trpMtd.active === 'mtd' && /MTD/.test(trpMtd.date) && addedWeekdays >= 0
          && (addedWeekdays > 0 ? trpMtd.rings !== trpRange.rings
                                : trpMtd.rings === trpRange.rings),
        JSON.stringify(Object.assign({ sameWindow: sameWindow, addedWeekdays: addedWeekdays,
          rangeSpan: rangeSpan, mtdSpan: mtdSpan }, trpMtd)));
      record(role + ': switching back to Range restores the page-window figures',
        trpBack.active === 'range' && trpBack.rings === trpRange.rings
          && trpBack.rows === trpRange.rows,
        JSON.stringify(trpBack));
    }

    // Roadmap follow-on (Batch 4 ride-along): the Queue Call Data card's own
    // Yesterday / MTD / Range toggle had only source pins -- no driver had ever
    // clicked it (Range shipped in the #304 batch on pins alone). A period
    // switch re-renders from the stashed snapshot (no RPC), so the property is
    // that the active button, the card TITLE and the tiles follow the click,
    // and that Yesterday restores the original card byte-for-byte.
    {
      const qcdRead = () => page.evaluate(() => {
        const shown = (el) => !!el && el.style.display !== 'none' && el.offsetParent !== null;
        const bar = document.getElementById('dept-qcd-period');
        return {
          barShown: shown(bar),
          rangeShown: shown(document.querySelector('#dept-qcd-period [data-period="range"]')),
          active: Array.from(document.querySelectorAll('#dept-qcd-period .dept-qcd-period-btn'))
            .filter((b) => b.classList.contains('active'))
            .map((b) => b.getAttribute('data-period')).join(','),
          title: (document.getElementById('dept-qcd-title') || {}).textContent || '',
          tiles: (document.getElementById('dept-qcd-tiles') || {}).innerHTML || '',
        };
      });
      const qcdPick = (p) => page.evaluate((sel) => {
        const b = document.querySelector('#dept-qcd-period [data-period="' + sel + '"]');
        if (b) b.click();
      }, p);
      const q0 = await qcdRead();
      await qcdPick('mtd');
      await page.waitForTimeout(600);
      const qMtd = await qcdRead();
      await qcdPick('range');
      await page.waitForTimeout(600);
      const qRange = await qcdRead();
      await qcdPick('yesterday');
      await page.waitForTimeout(600);
      const qBack = await qcdRead();
      record(role + ': the Queue Call Data card offers Yesterday / MTD / Range and starts on Yesterday',
        q0.barShown && q0.rangeShown && q0.active === 'yesterday' && /Queue Call Data — \w{3} \w{3} \d/.test(q0.title),
        JSON.stringify({ barShown: q0.barShown, rangeShown: q0.rangeShown, active: q0.active, title: q0.title }));
      record(role + ': MTD switches the active button and the card title',
        qMtd.active === 'mtd' && /Month to date/.test(qMtd.title) && qMtd.tiles.length > 0,
        JSON.stringify({ active: qMtd.active, title: qMtd.title }));
      record(role + ': Range names the selected window on the card',
        qRange.active === 'range' && /→/.test(qRange.title) && qRange.title !== qMtd.title,
        JSON.stringify({ active: qRange.active, title: qRange.title }));
      record(role + ': Yesterday restores the original card',
        qBack.active === 'yesterday' && qBack.title === q0.title && qBack.tiles === q0.tiles,
        JSON.stringify({ active: qBack.active, title: qBack.title, same: qBack.tiles === q0.tiles }));
    }

    // R17d: the trend Calendar is available at ANY window length. On the dept
    // page's default single-day window (INV-43) the selected range cannot fill
    // a calendar, so the renderer falls back to the server's year-to-date
    // series -- which must (a) leave the toggle enabled, (b) draw a grid with
    // more months than the window has, and (c) CAPTION itself, since an
    // uncaptioned grid of the year reads as the selected day's data.
    {
      await page.click('#my-dept-btn');
      await page.waitForTimeout(4000);
      await openInsSection(page, 'ins-trend-fold');
      await page.waitForTimeout(1200);
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('#ins-trend-render-toggle .seg-btn'))
          .find((x) => (x.textContent || '').trim() === 'Calendar');
        if (b) b.click();
      });
      await page.waitForTimeout(1200);
      const cal = await page.evaluate(() => {
        const host = document.getElementById('ins-trend-calendar');
        const btn = Array.from(document.querySelectorAll('#ins-trend-render-toggle .seg-btn'))
          .find((x) => (x.textContent || '').trim() === 'Calendar');
        return {
          span: (document.getElementById('from-date') || {}).value + '..'
                + (document.getElementById('to-date') || {}).value,
          enabled: !!btn && !btn.disabled,
          active: !!btn && /\bactive\b/.test(btn.className),
          shown: !!host && host.style.display !== 'none',
          cells: host ? host.querySelectorAll('.ins-cal-drill').length : 0,
          months: host ? ((host.querySelector('.ins-cal-month-pos') || {}).textContent || '') : '',
          note: host ? ((host.querySelector('.ins-cal-ytd-note') || {}).textContent || '') : '',
        };
      });
      record(role + ': calendar is offered on a window too short to fill one',
        cal.enabled && cal.active && cal.shown && cal.cells > 0, JSON.stringify(cal));
      record(role + ': the short-window calendar draws the YEAR, captioned as such',
        /of \d+/.test(cal.months) && /year to date/i.test(cal.note),
        'months="' + cal.months + '" note="' + cal.note.trim() + '"');
    }

    // R18d: the DQE-silence queue-lens badge. The fixture turns out to ship a
    // LIVE specimen of the incident shape -- Billing has QCD rows but no DQE
    // agents at all -- so the REAL server code computes dqeSilence for it and
    // the positive case is asserted permanently, no planted payload needed.
    // Both directions matter: the silent dept gets the labeled queue-lens
    // block, and every dept WITH ring activity gets none (a badge on a
    // healthy tile means ovBuildDqeSilenceNote_'s gate broke). Data-driven
    // off each tile's own Rung stat so fixture count drift can't break it.
    {
      await page.click('#overview-btn');
      await page.waitForTimeout(2000);
      const silence = await page.evaluate(() => {
        const tiles = Array.from(document.querySelectorAll('.ov-dept-tile'));
        return tiles.map((t) => {
          const rungLbl = Array.from(t.querySelectorAll('.ov-dept-stat-label'))
            .find((l) => l.textContent.trim() === 'Rung');
          const rung = rungLbl
            ? Number((rungLbl.parentElement.textContent.replace(/[^0-9]/g, '')) || 0) : null;
          const badge = t.querySelector('.ov-dqe-silence');
          return { dept: t.getAttribute('data-dept'), rung: rung,
                   badge: !!badge,
                   badgeText: badge ? badge.textContent.replace(/\s+/g, ' ').trim() : '' };
        });
      });
      const silent = silence.filter((t) => t.badge);
      const wrong = silence.filter((t) => t.badge && t.rung > 0);
      record(role + ': the queue-only fixture dept gets the DQE-silence queue-lens badge',
        silent.length >= 1 && /queue calls/.test(silent[0].badgeText)
          && /Agent data dark/.test(silent[0].badgeText),
        JSON.stringify(silent));
      record(role + ': no silence badge on any dept WITH ring activity',
        wrong.length === 0, JSON.stringify(wrong));
      // Return to the dept page -- the blocks below assume it (the queue
      // calendar's metric select lives in the Insights region there).
      await page.click('#my-dept-btn');
      await page.waitForTimeout(3500);
    }

    // R18b (owner): the all-departments report shares ONE tally scale, the
    // THE COMPANY AGGREGATE LINE (owner request 2026-09-18). Both halves are
    // asserted for BOTH roles, because the interesting property is the
    // asymmetry: the company rate is admin-only data (INV-39, and it rides
    // inside `companyAggregate` so personalizeOverview_ strips it wholesale),
    // and a manager who could see it would be a real leak, not a cosmetic bug.
    // Also asserted: it takes NO dept hue -- it is a reference series, and a
    // cycled 15th categorical hue would collide with a department's identity.
    {
      const co = await page.evaluate(() => {
        const ch = (window.Chart && window.Chart.getChart)
          ? window.Chart.getChart('ov-trend-chart') : null;
        if (!ch) return { chart: false };
        const sets = ch.data.datasets || [];
        const c = sets.find((d) => d.label === 'Company') || null;
        const deptColors = sets.filter((d) => d._deptName)
          .map((d) => String(d._origBorder || d.borderColor));
        return {
          chart: true,
          present: !!c,
          points: c ? c.data.filter((v) => v != null).length : 0,
          width: c ? c.borderWidth : null,
          dash: c ? JSON.stringify(c.borderDash || []) : null,
          hasDeptName: c ? !!c._deptName : null,
          sharesDeptHue: c ? deptColors.indexOf(String(c.borderColor)) !== -1 : null,
          inRange: c ? (function () {
            // A weighted mean can never sit outside the dept spread, so a
            // point that does means the arithmetic is wrong.
            const i = c.data.findIndex((v) => v != null);
            if (i < 0) return null;
            const dept = sets.filter((d) => d._deptName)
              .map((d) => d.data[i]).filter((v) => v != null);
            if (!dept.length) return null;
            return c.data[i] >= Math.min.apply(null, dept) - 0.05
                && c.data[i] <= Math.max.apply(null, dept) + 0.05;
          })() : null,
        };
      });
      if (role === 'admin') {
        record('admin: the Company aggregate line is on the % chart',
          co.chart && co.present && co.points > 0, JSON.stringify(co));
        record('admin: the Company line is a REFERENCE series, not a 15th dept',
          co.present && co.width === 3 && co.dash === '[]'
            && co.hasDeptName === false && co.sharesDeptHue === false,
          JSON.stringify(co));
        record('admin: the Company point sits inside the dept spread (weighted, not stray)',
          co.inRange === true, 'inRange=' + co.inRange);
      } else {
        // Step 2 #6 (owner 2026-10-16): managers get the Company LINE -- the
        // chart series only; the aggregate figures stay admin-only (INV-39,
        // pinned server-side by overview-chart-answered + the CH-4 golden).
        record('manager: the Company LINE is on the % chart as a reference series (Step 2 #6)',
          co.chart && co.present && co.points > 0 && co.width === 3 && co.hasDeptName === false,
          JSON.stringify(co));
      }
    }

    // MD2 (owner 2026-11-20): the "Avg answer time" view. Dept lines in whole
    // seconds from queue data, an m:ss axis, NO target line, and the Company
    // line for an admin ONLY -- a manager's payload does not carry that series
    // (pinned server-side by overview-chart-answered + the CH-4 golden), so
    // the rendered check here is that none is drawn. Switched back afterwards:
    // the checks below read the % view.
    {
      const clickMetric = async (m) => {
        await page.evaluate((mm) => {
          const b = document.querySelector('#ov-chart-tabs .ir-tab[data-metric="' + mm + '"]');
          if (b) b.click();
        }, m);
        await page.waitForTimeout(700);
      };
      await clickMetric('avgAnswer');
      const aa = await page.evaluate(() => {
        const ch = (window.Chart && window.Chart.getChart) ? window.Chart.getChart('ov-trend-chart') : null;
        if (!ch) return { chart: false };
        const sets = ch.data.datasets || [];
        const deptVals = [];
        // A bridged exception day carries an interpolated value, not a figure.
        sets.filter((d) => d._deptName).forEach((d) => d.data.forEach((v, i) => {
          if (v != null && !(d._bridged && d._bridged[i])) deptVals.push(v);
        }));
        const c = sets.find((d) => d.label === 'Company') || null;
        // Read from the axis OPTIONS: the Overview may be off screen at this
        // point in the walk, and a zero-height canvas lays out a single tick.
        const yo = (ch.options.scales && ch.options.scales.y) || {};
        const cb = yo.ticks && yo.ticks.callback;
        const tab = document.querySelector('#ov-chart-tabs .ir-tab[data-metric="avgAnswer"]');
        return {
          chart: true,
          points: deptVals.length,
          whole: deptVals.every((v) => Number.isInteger(v) && v > 0 && v < 3600),
          tick65: cb ? String(cb(65)) : '', step: yo.ticks ? yo.ticks.stepSize : null, axisMin: yo.min, axisMax: yo.max,
          company: !!c, companyPoints: c ? c.data.filter((v) => v != null).length : 0,
          dashed: sets.filter((d) => (d.borderDash || []).length === 2 && !d._deptName && d.label !== 'Company').length,
          header: ((document.getElementById('ov-chart-header-label') || {}).textContent || '').trim(),
          pressed: !!tab && tab.getAttribute('aria-pressed') === 'true',
        };
      });
      record(role + ': MD2 the Avg answer time view draws dept lines in whole seconds on an m:ss axis, with no target line',
        aa.chart && aa.pressed && aa.points > 0 && aa.whole && aa.tick65 === '1:05'
          && aa.step > 0 && aa.axisMax > aa.axisMin && aa.axisMax % aa.step === 0 && aa.axisMin % aa.step === 0 && aa.dashed === 0 && /\(queue\)/.test(aa.header),
        JSON.stringify(aa));
      if (role === 'admin') {
        record('admin: MD2 the Company line is on the Avg answer time view', aa.company && aa.companyPoints > 0, JSON.stringify(aa));
      } else {
        record('manager: MD2 no Company line on the Avg answer time view (admin-only)', aa.company === false, JSON.stringify(aa));
      }
      await clickMetric('pct');
    }

    // same fix the email got in R18 -- a per-section unit made bar length
    // incomparable between departments, which is the same misread whether the
    // rows sit in an inbox or on a page. Asserted as the PROPERTY (monotonic
    // in volume) plus the two structural consequences: exactly one legend,
    // and no per-dept block-size note left behind.
    if (role === 'admin') {
      await page.evaluate(() => {
        const b = document.getElementById('ov-qcd-alldept-btn');
        if (b) b.click();
      });
      await page.waitForTimeout(2600);
      const qcd = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.qcd-alldept-table tbody tr'))
          .filter((tr) => tr.querySelector('.ans-tally'));
        return {
          legends: document.querySelectorAll('.qcd-tally-legend').length,
          perDeptNotes: document.querySelectorAll('.qcd-deptrow-unit').length,
          pairs: rows.map((tr) => ({
            calls: Number(((tr.querySelectorAll('td.num')[0] || {}).textContent || '0').replace(/[^0-9]/g, '')),
            blocks: tr.querySelectorAll('.ans-tally .tly').length,
            clip: !!tr.querySelector('.tly-clip'),
          })),
        };
      });
      const sorted = qcd.pairs.slice().sort((a, b) => a.calls - b.calls);
      const inversion = sorted.find((r, i) => i > 0 && r.blocks < sorted[i - 1].blocks && !sorted[i - 1].clip);
      record(role + ': the all-dept report tally is monotonic in call volume',
        qcd.pairs.length >= 3 && !inversion,
        inversion ? JSON.stringify(inversion) : JSON.stringify(qcd.pairs.slice(0, 4)));
      record(role + ': its block size is disclosed ONCE, with no per-dept note left over',
        qcd.legends === 1 && qcd.perDeptNotes === 0,
        'legends=' + qcd.legends + ' perDeptNotes=' + qcd.perDeptNotes);
      await page.evaluate(() => {
        const m = document.getElementById('qcd-alldept-modal');
        const c = m && m.querySelector('.modal-close');
        if (c) c.click();
      });
      await page.waitForTimeout(600);
    }

    // R18 (item 8): the QUEUE metric reaches the calendar too. R17d left it
    // span-gated because queueHealth.dailySeries covers the selected window
    // only and no year-scoped queue series existed; QCDReport now emits
    // ytdDailySeries from the 12-month trend pass it already runs. The
    // assertion is the same three-part one as the team metrics -- enabled,
    // drawn, and CAPTIONED -- because an uncaptioned year of abandon rates
    // reads as the selected day's.
    // MD4 (owner 2026-11-20): the queue series left the Trend dropdown for
    // the Queue health section's OWN chart, so these run there now.
    {
      await openInsSection(page, 'ins-qh-fold');
      await page.waitForTimeout(1200);
      const qhRead = function () {
        return page.evaluate(() => {
          const vis = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).display !== 'none';
          const c = document.getElementById('ins-qh-chart');
          const ch = (c && window.Chart) ? Chart.getChart(c) : null;
          const cal = document.querySelector('#ins-qh-chart-view .seg-btn[data-view="calendar"]');
          const host = document.getElementById('ins-qh-calendar');
          const sets = ch ? ch.data.datasets : [];
          const vals = sets.filter((d) => !/threshold/.test(d.label)).reduce((a, d) => a.concat(d.data.filter((v) => v != null)), []);
          return {
            card: vis(document.getElementById('ins-qh-chart-card')),
            title: (document.getElementById('ins-qh-chart-title') || {}).textContent || '',
            drawn: !!ch && ch.width > 0, sets: sets.length, hasValues: vals.length > 0,
            allSeconds: vals.every((v) => Number.isInteger(v) && v > 0),
            ticks: ch ? ch.scales.y.ticks.map((t) => String(t.label)) : [],
            widths: sets.filter((d) => !/threshold|Dept total/.test(d.label)).map((d) => d.borderWidth),
            calendarOff: !cal || cal.disabled, calShown: vis(host),
            calCells: host ? host.querySelectorAll('.ins-cal-drill').length : 0,
            calNote: host ? ((host.querySelector('.ins-cal-ytd-note') || {}).textContent || '') : '',
            pressed: Array.from(document.querySelectorAll('.ins-qh-th-btn')).filter((b) => b.getAttribute('aria-pressed') === 'true')
              .map((b) => b.getAttribute('data-qh-metric')).join(','),
            trendOpts: Array.from(document.querySelectorAll('#ins-trend-metric option')).map((o) => o.value).join(','),
            label: c ? (c.getAttribute('aria-label') || '') : '',
          };
        });
      };
      const qhMetric = async (value) => { await page.selectOption('#ins-qh-chart-metric', value); await page.waitForTimeout(900); };
      const qhView = async (view) => {
        await page.evaluate((v) => { const b = document.querySelector('#ins-qh-chart-view .seg-btn[data-view="' + v + '"]'); if (b && !b.disabled) b.click(); }, view);
        await page.waitForTimeout(900);
      };
      await qhMetric('abandonedPct');
      await qhView('monthly');
      const q0 = await qhRead();
      record(role + ': MD4 Queue health has its own trend chart with the table (one line per queue), and the Trend dropdown has no "Queue:" entries',
        q0.card && q0.drawn && q0.sets >= 2 && q0.hasValues && /^Abandoned % by queue/.test(q0.title) && q0.pressed === 'abandonedPct'
          && !/queues:/.test(q0.trendOpts) && /^answered,pct,missed,volume/.test(q0.trendOpts) && /by queue/.test(q0.label),
        JSON.stringify(q0));
      // A column header is a real button that switches the charted metric.
      await page.evaluate(() => { const b = document.querySelector('.ins-qh-th-btn[data-qh-metric="totalCalls"]'); if (b) b.click(); });
      await page.waitForTimeout(900);
      const q1 = await qhRead();
      record(role + ': MD4 a table column heading switches the chart to that metric',
        q1.drawn && /^Total calls by queue/.test(q1.title) && q1.pressed === 'totalCalls' && q1.calendarOff, JSON.stringify(q1));
      // Hovering AND focusing a queue's row highlights that queue's line.
      const base = q1.widths.slice();
      const rowSel = '#ins-qh-tbody tr.ins-qh-row[data-queue]';
      const multi = base.length > 1;
      await page.hover(rowSel + ' td.num');
      await page.waitForTimeout(300);
      const hov = (await qhRead()).widths;
      await page.mouse.move(4, 4);
      await page.waitForTimeout(300);
      const out = (await qhRead()).widths;
      await page.focus(rowSel + ' .qcd-expand-toggle');
      await page.waitForTimeout(300);
      const foc = (await qhRead()).widths;
      await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
      await page.waitForTimeout(300);
      const blur = (await qhRead()).widths;
      record(role + ': MD4 hovering a queue\'s table row highlights its line, and so does keyboard focus; leaving restores every line',
        !multi || (hov[0] > base[0] && hov.slice(1).every((w, i) => w === base[i + 1]) && String(out) === String(base)
          && foc[0] > base[0] && String(blur) === String(base)),
        JSON.stringify({ base: base, hover: hov, out: out, focus: foc, blur: blur }));
      // R18 (item 8), relocated: the queue Abandoned % calendar at any window
      // length -- drawn from the year-to-date queue series, and CAPTIONED.
      await qhMetric('abandonedPct');
      const calBefore = await qhRead();
      await qhView('calendar');
      const qc = await qhRead();
      record(role + ': the queue abandon-% metric offers the calendar at any window length',
        !calBefore.calendarOff, JSON.stringify({ calendarOff: calBefore.calendarOff }));
      record(role + ': the queue calendar draws from the year-to-date queue series, captioned',
        qc.calShown && qc.calCells > 0 && /year to date/i.test(qc.calNote + ' ' + qc.title), JSON.stringify(qc));
      // P6 (owner 2026-11-13), relocated: the two answer-time queue metrics --
      // seconds on a minutes:seconds axis, one line per queue, line-only.
      await qhView('monthly');
      await qhMetric('longestWait');
      const lwT = await qhRead();
      record(role + ': P6 the queue chart plots Longest wait in minutes:seconds, line-only',
        lwT.drawn && lwT.sets > 0 && lwT.hasValues && lwT.allSeconds && /^Longest wait by queue/.test(lwT.title)
          && lwT.ticks.length > 1 && lwT.ticks.every((t) => /^(\d+:)?\d+:\d\d$/.test(t)) && lwT.calendarOff,
        JSON.stringify(lwT));
      await qhMetric('avgAnswer');
      const aaT = await qhRead();
      record(role + ': P6 the queue chart plots Avg answer time the same way',
        aaT.drawn && aaT.sets > 0 && aaT.hasValues && aaT.allSeconds && /^Avg answer time by queue/.test(aaT.title)
          && aaT.ticks.every((t) => /^(\d+:)?\d+:\d\d$/.test(t)),
        JSON.stringify(aaT));
      await qhMetric('abandonedPct');
      // The block this replaced left the TRENDS chart on Line for the admin (an
      // earlier step puts it on Calendar); the checks further down assume that.
      if (role === 'admin') {
        await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('#ins-trend-render-toggle .seg-btn')).find((x) => (x.textContent || '').trim() === 'Line');
          if (btn) btn.click();
        });
        await page.waitForTimeout(600);
      }
    }

    // R18 (item 4a): flipping light -> dark REPAINTS the charts that are on
    // screen, not just the Overview one. Chart.js bakes THEME.* at
    // construction, so a chart built under the light palette keeps drawing
    // near-black gridlines on a near-black canvas after the flip -- the zero
    // baseline vanished. Asserted on the palette each chart was BUILT with
    // (baked in at construction, not readable from any DOM attribute) via the
    // raw per-chart config -- both that the chart was rebuilt at all and that
    // it came back carrying dark tokens.
    {
      // Step 3: the admin's agents chart lives in a collapsed brief row.
      await openInsSection(page, 'ins-agents-fold');
      await openInsSection(page, 'ins-trend-fold');
      await page.waitForTimeout(1000);
      const snap = () => page.evaluate(() => {
        const out = { mode: document.body.getAttribute('data-mode'),
                      line: getComputedStyle(document.body).getPropertyValue('--line').trim(),
                      charts: {} };
        ['dept-missed-chart', 'ins-trend-chart', 'ins-cards-chart'].forEach((id) => {
          const c = document.getElementById(id);
          if (!c || c.offsetParent === null) return;
          const ch = (window.Chart && window.Chart.getChart) ? window.Chart.getChart(c) : null;
          if (!ch) return;
          const raw = ((ch.config && ch.config._config && ch.config._config.options) || {});
          const y = ((raw.scales || {}).y) || ((raw.scales || {}).y1) || {};
          out.charts[id] = { cid: ch.id, tick: (y.ticks || {}).color || '' };
        });
        return out;
      });
      const before = await snap();
      await page.click('#mode-btn');
      await page.waitForTimeout(1600);
      const after = await snap();
      const ids = Object.keys(before.charts);
      const rebuilt = ids.filter((id) => after.charts[id] && after.charts[id].cid !== before.charts[id].cid);
      const retinted = ids.filter((id) => after.charts[id]
        && after.charts[id].tick && after.charts[id].tick !== before.charts[id].tick);
      record(role + ': dark-mode flip rebuilds every on-screen dept chart (not just Overview)',
        ids.length >= 2 && rebuilt.length === ids.length && after.mode === 'dark',
        'mode=' + after.mode + ' charts=' + ids.join(',') + ' rebuilt=' + rebuilt.join(','));
      record(role + ': the rebuilt dept charts carry the DARK palette, not stale light tokens',
        ids.length >= 2 && retinted.length === ids.length && after.line !== before.line,
        'line ' + before.line + '->' + after.line + ' retinted=' + retinted.join(','));
      await page.click('#mode-btn');           // leave the page as we found it
      await page.waitForTimeout(1200);
    }

    // R18: a To-date past the last day WITH DATA is clamped, and the
    // correction is stated. This is a numbers bug, not a cosmetic one: every
    // per-workday figure divides by the INV-35 working-day count of the
    // SELECTED window, so trailing empty days silently deflated the pace
    // (two surfaces disagreed -- 273.8/day vs 365/day on the same data).
    // Asserted on the HAND-TYPED path, which is the one with no preset to
    // fall back on.
    {
      await page.click('#my-dept-btn');
      await page.waitForTimeout(3800);
      const clamp = await page.evaluate(async () => {
        const t = document.getElementById('to-date');
        const latest = t.value;                       // default == latest data
        t.value = (Number(latest.slice(0, 4)) + 1) + '-12-31';
        t.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 1200));
        const note = document.getElementById('dept-clamp-note');
        return {
          latest: latest,
          to: t.value,
          from: (document.getElementById('from-date') || {}).value,
          noteShown: !!note && note.style.display !== 'none' && !!note.textContent,
        };
      });
      record(role + ': a To-date past the data is clamped back to it',
        clamp.to === clamp.latest && clamp.to <= clamp.latest, JSON.stringify(clamp));
      record(role + ': the clamp states the correction rather than moving dates silently',
        clamp.noteShown, JSON.stringify(clamp));
      // Never invert the range: a fully-future window pulls From back too.
      record(role + ': clamping never leaves From after To',
        !clamp.from || !clamp.to || clamp.from <= clamp.to, JSON.stringify(clamp));
    }

    // R17h (Options A+B): the missed-call slices share ONE renderer and
    // cross-link to each other. Three load-bearing properties: an agent
    // card's ring time opens the DEPT-WIDE hour-bucket drill; that drill
    // renders through the shared lens (not its retired private markup); and
    // a row's agent name jumps back to that agent's card. The round trip is
    // the assertion -- each half is useless if the other end is missing.
    {
      await page.click('#my-dept-btn');
      await page.waitForTimeout(4000);
      const bucketOpened = await page.evaluate(() => {
        const link = document.querySelector('#dept-missed-detail .ms-bucket-link');
        if (!link) return null;
        link.click();
        return true;
      });
      await page.waitForTimeout(900);
      const drill = await page.evaluate(() => {
        const body = document.getElementById('dept-bucket-detail-body');
        const wrap = document.getElementById('dept-missed-bucket-detail');
        if (!body || !wrap) return null;
        return {
          open: wrap.style.display !== 'none',
          shared: !!body.querySelector('.heat-drill-list'),
          legacy: !!body.querySelector('.bucket-detail-list'),
          rows: body.querySelectorAll('.heat-drill-row').length,
          agentLinks: body.querySelectorAll('.ms-agent-link').length,
          // the retired grid's trap: content wider than the narrow panel
          overflowX: body.scrollWidth - body.clientWidth,
        };
      });
      record(role + ': an agent card ring opens the dept-wide bucket drill',
        !!bucketOpened && !!drill && drill.open && drill.rows > 0, JSON.stringify(drill));
      record(role + ': the bucket drill renders through the SHARED missed lens',
        !!drill && drill.shared && !drill.legacy && drill.overflowX <= 0, JSON.stringify(drill));
      if (drill && drill.agentLinks > 0) {
        const landed = await page.evaluate(async () => {
          const link = document.querySelector('#dept-bucket-detail-body .ms-agent-link');
          const want = link.getAttribute('data-ms-agent');
          link.click();
          // The scroll is smooth; wait past it before measuring where it landed.
          await new Promise((r) => setTimeout(r, 1600));
          const lit = document.querySelector('#dept-missed-detail [data-agent-card].qs-spotlight')
            || document.querySelector('#dept-missed-detail [data-agent-card="' + want + '"]');
          const out = { want: want, got: lit ? lit.getAttribute('data-agent-card') : null,
                        open: lit ? lit.open : false };
          if (lit) {
            // R18b: how much of the sticky chrome covers the top of the page.
            let inset = 0;
            document.querySelectorAll('#dept-page .controls, #insights-results > .ir-results-header')
              .forEach((el) => {
                if (!el || !el.offsetHeight) return;
                const cs = getComputedStyle(el);
                if (cs.position !== 'sticky') return;
                inset = Math.max(inset, (parseFloat(cs.top) || 0) + el.getBoundingClientRect().height);
              });
            const r = lit.getBoundingClientRect();
            out.top = Math.round(r.top);
            out.bottom = Math.round(r.bottom);
            out.inset = Math.round(inset);
            out.vh = window.innerHeight;
            out.fits = r.height <= (window.innerHeight - inset);
          }
          return out;
        });
        record(role + ': a drill row\'s agent name jumps to that agent\'s card',
          !!landed.got && landed.got === landed.want && landed.open, JSON.stringify(landed));
        // R18b (owner): the spotlight must land the card FULLY visible. The old
        // scrollIntoView({block:'start'}) put its top at the viewport top --
        // i.e. underneath the pinned controls strip -- so the card it was
        // drawing attention to was the part that got covered.
        record(role + ': the spotlighted card clears the sticky chrome',
          landed.top == null || landed.top >= landed.inset - 1, JSON.stringify(landed));
        record(role + ': and its bottom is on screen when it can be',
          landed.top == null || !landed.fits || landed.bottom <= landed.vh + 1,
          JSON.stringify(landed));
      }
    }

    // R17a: rings of one abandoned call group on the agent cards -- the
    // fixture seeds a re-rung parent (same id twice), so at least one group
    // must render, with the id badge ONCE inside it (deduping the repeat)
    // and the explainer as a hover title, not visible text.
    {
      await page.click('#my-dept-btn');
      await page.waitForTimeout(4000);
      const groups = await page.$$eval('#dept-missed-detail .ms-callgroup', function (ns) {
        return ns.map(function (n) {
          return { rings: n.querySelectorAll('li').length,
                   badges: n.querySelectorAll('.parent-id').length,
                   title: n.getAttribute('title') || '',
                   captionText: (n.textContent.match(/same call/i) || []).length };
        });
      }).catch(function () { return []; });
      record(role + ': re-rung abandoned call renders as ONE group', groups.length >= 1,
        'groups=' + groups.length);
      if (groups.length) {
        const g = groups[0];
        record(role + ': group carries one id badge + a hover explainer, no visible caption',
          g.rings >= 2 && g.badges === 1 && /rang \d+×/.test(g.title) && g.captionText === 0,
          JSON.stringify(g));
      }
    }

    // UX-2 (owner 2026-10-13): the ranked brief is ADMIN-ONLY while trialled
    // and replaces the headline banner for the admin; a manager keeps the
    // headline and never sees the brief, and Agents leads the report as an
    // OPEN fold, ahead of Queue health, Team detail and the trend.
    // Step 3 (owner 2026-10-16): for the admin the brief is an ACCORDION under
    // the team cards, above the agent table -- each section moved into its
    // row's slot, every one COLLAPSED on load, opening in place. Reloaded
    // first: earlier checks opened rows, and the open state lasts the load.
    {
      await page.reload();
      await page.waitForTimeout(2500);
      await page.click('#my-dept-btn');
      await page.waitForTimeout(3500);
      const ux2 = await page.evaluate(function () {
        const vis = function (el) { return !!el && el.offsetParent !== null && getComputedStyle(el).display !== 'none'; };
        const after = function (a, b) { return !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); };
        const brief = document.getElementById('ins-brief');
        const head = document.getElementById('ins-headline');
        const rows = brief ? Array.from(brief.querySelectorAll('.ins-brief-row')) : [];
        const tierOf = function (b) { return (b.className.match(/ins-brief--(red|amber|green|grey)/) || [])[1] || ''; };
        const order = { red: 0, amber: 1, green: 2, grey: 3 };
        const tiers = rows.map(tierOf);
        let ranked = true;
        for (let i = 1; i < tiers.length; i++) if (order[tiers[i]] < order[tiers[i - 1]]) ranked = false;
        const ids = ['ins-agents-fold', 'ins-qh-fold', 'ins-team-detail', 'ins-trend-fold'].map(function (id) { return document.getElementById(id); });
        let inOrder = ids.every(Boolean);
        for (let j = 1; inOrder && j < ids.length; j++) {
          if (!after(ids[j - 1], ids[j])) inOrder = false;
        }
        const slots = brief ? Array.from(brief.querySelectorAll('.ins-brief-slot')) : [];
        return {
          briefVisible: vis(brief), rows: rows.length, tiers: tiers.join(','), ranked: ranked,
          keys: rows.map(function (b) { return b.getAttribute('data-brief-key'); }).join(','),
          // Step 1: each tier is an icon, with its word kept for screen readers.
          words: rows.every(function (b) {
            var sev = b.querySelector('.ins-brief-sev');
            return !!sev && !!sev.querySelector('svg.ins-brief-ico') && /\S/.test(((sev.querySelector('.sr-only') || {}).textContent || ''));
          }),
          top: brief ? ((brief.querySelector('.ins-brief-top') || {}).textContent || '') : '',
          headlineShown: vis(head), headlineHasText: !!(head && head.textContent.trim()),
          inOrder: inOrder, agentsOpen: !!(ids[0] && ids[0].open),
          agentsHead: ((document.getElementById('ins-agents-fold-head') || {}).textContent || '').trim(),
          // MD1: the direction of change is no longer a verdict -- no "slipping"
          // anywhere in the region, and the only trend pill is an improvement.
          md1Slip: ['dept-insights-region', 'ins-brief', 'ins-agents-fold'].some(function (id) {
            return /slipping/i.test(((document.getElementById(id) || {}).textContent || ''));
          }),
          md1DownPills: document.querySelectorAll('.ins-trend-pill.ins-trend-down, .ins-trend-pill.ins-trend-flat').length,
          md1Cards: document.querySelectorAll('[data-trend]').length,
          // Step 3: placement, collapsed-on-load, sections mounted in their rows.
          placed: after(document.getElementById('dept-team-strip'), brief) && after(brief, document.getElementById('dqe-table-title')),
          allCollapsed: slots.length > 0 && slots.every(function (sl) { return sl.hidden; })
            && rows.every(function (b) { return b.getAttribute('aria-expanded') === 'false'; }),
          mounted: !!(ids[0] && brief && brief.contains(ids[0])),
        };
      });
      record(role + ': MD1 the Agents heading counts behind and on track only; nothing reads "slipping" and no card carries a downward or steady pill',
        /^(\d+ behind the team \u00b7 \d+ on track|\d+ agents?, too few calls to compare)$/.test(ux2.agentsHead) && !ux2.md1Slip && ux2.md1DownPills === 0,
        JSON.stringify({ head: ux2.agentsHead, slip: ux2.md1Slip, downPills: ux2.md1DownPills, cards: ux2.md1Cards }));
      if (role === 'admin') {
        record('admin: UX-2 the ranked brief renders (top line + an icon row per section, word kept for screen readers, most urgent first)',
          ux2.briefVisible && ux2.rows >= 4 && ux2.ranked && ux2.words && /Answer rate|No calls/.test(ux2.top),
          JSON.stringify({ rows: ux2.rows, tiers: ux2.tiers, top: ux2.top.slice(0, 90) }));
        record('admin: UX-2 the brief replaces the headline banner', !ux2.headlineShown,
          'headlineShown=' + ux2.headlineShown);
        record('admin: Step 3 the brief sits under the team cards, above the agent table', ux2.placed,
          'placed=' + ux2.placed);
        record('admin: Step 3 every section starts collapsed, inside its row', ux2.allCollapsed && ux2.mounted,
          JSON.stringify({ collapsed: ux2.allCollapsed, mounted: ux2.mounted }));
        record('admin: Step 3 Outbound and Callbacks are their own rows', /outbound/.test(ux2.keys) && /callbacks/.test(ux2.keys),
          'keys=' + ux2.keys);
        // BR-4 (owner 2026-10-29): Agents and Team detail are ONE Team row --
        // the agents verdict then talk time per call; opening it shows the
        // agent cards, then the team detail under a plain sub-heading.
        {
          const teamRow = page.locator('#ins-brief .ins-brief-row[data-brief-key="agents"]');
          const before = await page.evaluate(function () {
            const b = document.querySelector('#ins-brief .ins-brief-row[data-brief-key="agents"]');
            return { label: b ? ((b.querySelector('.ins-brief-go') || {}).textContent || '').trim() : '',
                     text: b ? ((b.querySelector('.ins-brief-text') || {}).textContent || '') : '',
                     noDetailRow: !document.querySelector('#ins-brief [data-brief-key="detail"]') };
          });
          if (await teamRow.count()) { await teamRow.click(); await page.waitForTimeout(900); }
          const tm = await page.evaluate(function () {
            const slot = document.getElementById('ins-brief-slot-agents');
            const a = document.getElementById('ins-agents-fold'), d = document.getElementById('ins-team-detail');
            const sum = d && d.querySelector(':scope > summary');
            return { inSlot: !!(slot && a && d && slot.contains(a) && slot.contains(d)),
                     order: !!(a && d && (a.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING)),
                     bothOpen: !!(a && d && a.open && d.open), slotShown: !!(slot && !slot.hidden),
                     subHead: !!(sum && sum.offsetHeight > 0 && getComputedStyle(sum).pointerEvents === 'none') };
          });
          record('admin: BR-4 one Team row (agents verdict, then talk time per call) opens the agent cards, then the team detail',
            before.label === 'Team' && before.noDetailRow && /talk time \d+:\d{2}:\d{2} per call/.test(before.text)
              && tm.inSlot && tm.order && tm.bothOpen && tm.slotShown && tm.subHead,
            JSON.stringify(Object.assign({}, before, tm)));
          if (await teamRow.count()) { await teamRow.click(); await page.waitForTimeout(400); }
        }
        // A row opens its section IN PLACE, under the row, and draws its chart.
        // TT-1 (owner 2026-12-11): there is no Trend row -- the Trends fold
        // rides FIRST in the Team row, which opens the chart on Team total.
        const teamRow2 = page.locator('#ins-brief .ins-brief-row[data-brief-key="agents"]');
        if (await teamRow2.count()) {
          await page.evaluate(function () {   // the viewer's last choice was By agent; the row must not follow it
            const b = document.querySelector('#ins-trend-scope .seg-btn[data-scope="agent"]');
            if (b && !b.classList.contains('active')) b.click();
          });
          await teamRow2.click();
          await page.waitForTimeout(900);
          const o = await page.evaluate(function () {
            const f = document.getElementById('ins-trend-fold');
            const a = document.getElementById('ins-agents-fold');
            const slot = document.getElementById('ins-brief-slot-agents');
            const btn = document.querySelector('#ins-brief .ins-brief-row[data-brief-key="agents"]');
            const w = document.getElementById('ins-trend-wrap');
            const ch = (window.Chart && Chart.getChart) ? Chart.getChart('ins-trend-chart') : null;
            const sets = ch ? ch.data.datasets : [];
            const scope = Array.from(document.querySelectorAll('#ins-trend-scope .seg-btn'))
              .filter(function (b) { return b.classList.contains('active'); }).map(function (b) { return b.getAttribute('data-scope'); }).join(',');
            const cv = f && f.querySelector('canvas');
            // An earlier check leaves the trend on its Calendar view (a saved
            // pref), which hides the canvas -- either view drawn counts.
            const cal = document.getElementById('ins-trend-calendar');
            return { open: !!(f && f.open), inSlot: !!(slot && f && slot.contains(f)), slotShown: !!(slot && !slot.hidden),
                     first: !!(f && a && (f.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)),
                     inFold: !!(w && f && f.contains(w)), wraps: document.querySelectorAll('#ins-trend-wrap').length,
                     noTrendRow: !document.querySelector('#ins-brief [data-brief-key="trend"]'),
                     scope: scope, agentLines: sets.filter(function (d) { return d._agent; }).length,
                     expanded: btn && btn.getAttribute('aria-expanded'), focus: document.activeElement === btn,
                     canvas: !!(cv && cv.offsetWidth > 0 && cv.offsetHeight > 0)
                       || !!(cal && cal.offsetHeight > 0 && cal.querySelectorAll('.ins-cal-drill').length > 0) };
          });
          record('admin: TT-1 no Trend row; the Team row opens the Trends fold first, in place, on Team total (chart drawn, focus kept)',
            o.noTrendRow && o.open && o.inSlot && o.slotShown && o.first && o.inFold && o.wraps === 1 && o.scope === 'team'
              && o.agentLines === 0 && o.expanded === 'true' && o.focus && o.canvas, JSON.stringify(o));
          await page.evaluate(function () { document.querySelector('#ins-trend-scope .seg-btn[data-scope="agent"]').click(); });
          await page.waitForTimeout(700);
          const byAgent = await page.evaluate(function () {
            const ch = (window.Chart && Chart.getChart) ? Chart.getChart('ins-trend-chart') : null;
            return ch ? ch.data.datasets.filter(function (d) { return d._agent; }).length : 0;
          });
          await teamRow2.click();
          await page.waitForTimeout(400);
          const c = await page.evaluate(function () {
            const slot = document.getElementById('ins-brief-slot-agents');
            const btn = document.querySelector('#ins-brief .ins-brief-row[data-brief-key="agents"]');
            return { hidden: !!(slot && slot.hidden), expanded: btn && btn.getAttribute('aria-expanded') };
          });
          record('admin: Step 3 a second click collapses it', c.hidden && c.expanded === 'false', JSON.stringify(c));
          await teamRow2.click();
          await page.waitForTimeout(900);
          const back = await page.evaluate(function () {
            return Array.from(document.querySelectorAll('#ins-trend-scope .seg-btn'))
              .filter(function (b) { return b.classList.contains('active'); }).map(function (b) { return b.getAttribute('data-scope'); }).join(',');
          });
          record('admin: TT-1 the switch still draws By agent inside the Team row, and a reopened row is back on Team total',
            byAgent >= 2 && back === 'team', JSON.stringify({ byAgent: byAgent, back: back }));
          await teamRow2.click();
          await page.waitForTimeout(400);
        } else {
          record('admin: TT-1 no Trend row; the Team row opens the Trends fold first, in place, on Team total (chart drawn, focus kept)', false, 'no Team row');
        }
        // The brief follows the page's dates even with the bottom region
        // COLLAPSED (it used to freeze on the old window until reopened).
        {
          await page.evaluate(function () {
            const reg = document.getElementById('dept-insights-region');
            if (reg) reg.open = false;
            window.__HARNESS__.calls.length = 0;
          });
          await page.waitForTimeout(300);
          await page.locator('#date-presets .date-preset-chip', { hasText: 'Last 7 days' }).click();
          await page.waitForTimeout(2500);
          const fr = await page.evaluate(function () {
            const f = document.getElementById('from-date').value, t = document.getElementById('to-date').value;
            const runs = window.__HARNESS__.calls.filter(function (c) { return c.fn === 'getInsightsReport'; })
              .map(function (c) { return (c.args[0] || {}).from + '..' + (c.args[0] || {}).to; });
            const reg = document.getElementById('dept-insights-region');
            return { want: f + '..' + t, runs: runs, regionOpen: !!(reg && reg.open) };
          });
          record('admin: the brief re-runs for a new window while the bottom Insights region is collapsed',
            !fr.regionOpen && fr.runs.indexOf(fr.want) >= 0, JSON.stringify(fr));
          // Exports show the sections the brief holds: Print moves them home
          // for the print and back after; Copy image's clone puts them home.
          const ids = ['ins-agents-fold', 'ins-trend-fold', 'ins-team-detail'];
          const pr = await page.evaluate(function (ids) {
            return new Promise(function (resolve) {
              const realPrint = window.print;
              window.print = function () {
                const reg = document.getElementById('dept-insights-region');
                window.__printSnap = ids.map(function (id) { const el = document.getElementById(id); return !!(el && reg && reg.contains(el)); });
              };
              document.querySelector('#dept-export-menu [data-action="ins-print"]').click();
              setTimeout(function () {
                window.print = realPrint;
                const b = document.getElementById('ins-brief');
                resolve({ atPrint: window.__printSnap || null,
                          backInBrief: ids.map(function (id) { const el = document.getElementById(id); return !!(el && b && b.contains(el)); }) });
              }, 400);
            });
          }, ids);
          record('admin: Print shows the brief-held sections, then puts them back in the brief',
            !!pr.atPrint && pr.atPrint.every(Boolean) && pr.backInBrief.every(Boolean), JSON.stringify(pr));
          const cp = await page.evaluate(function (ids) {
            return new Promise(function (resolve) {
              const real = window.html2canvas;
              window.html2canvas = function (root, opts) {
                const doc = document.cloneNode(true);
                if (opts && opts.onclone) opts.onclone(doc);
                const res = doc.getElementById(root.id);
                window.__capSnap = ids.map(function (id) { const el = doc.getElementById(id); return !!(el && res && res.contains(el)); });
                const c = document.createElement('canvas'); c.width = 1; c.height = 1;
                return Promise.resolve(c);
              };
              document.querySelector('#dept-export-menu [data-action="ins-copy"]').click();
              setTimeout(function () {
                window.html2canvas = real;
                const b = document.getElementById('ins-brief');
                resolve({ inCapture: window.__capSnap || null,
                          liveUntouched: ids.map(function (id) { const el = document.getElementById(id); return !!(el && b && b.contains(el)); }) });
              }, 600);
            });
          }, ids);
          // The side panels' ⓘ is itself the glossary glyph: hovering it must
          // not append a second one (.gloss::after).
          const hint = page.locator('#dept-qcd-snapshot .side-hint-i, #dept-team-rings .side-hint-i').first();
          if (await hint.count()) {
            await hint.hover({ force: true });
            const after = await page.evaluate(function () {
              return Array.from(document.querySelectorAll('.side-hint-i.gloss')).map(function (el) {
                return getComputedStyle(el, '::after').content;
              });
            });
            record('side-panel info icon shows one circled i on hover, not two',
              after.length > 0 && after.every(function (c) { return c === 'none' || c === 'normal'; }), JSON.stringify(after));
          }
          record('admin: Copy image captures the brief-held sections (the live page is untouched)',
            !!cp.inCapture && cp.inCapture.every(Boolean) && cp.liveUntouched.every(Boolean), JSON.stringify(cp));
          await page.evaluate(function () {
            const reg = document.getElementById('dept-insights-region');
            if (reg) reg.open = true;
          });
          await page.waitForTimeout(800);
        }
      } else {
        // MD3: with no brief the ONE trend chart stays in the Trends fold and
        // the switch alone picks the scope. Left as found (fold shut, Team total).
        {
          const read = function () {
            return page.evaluate(function () {
              const vis = function (el) { return !!el && el.offsetParent !== null && getComputedStyle(el).display !== 'none'; };
              const w = document.getElementById('ins-trend-wrap');
              const ch = (window.Chart && Chart.getChart) ? Chart.getChart('ins-trend-chart') : null;
              const sets = ch ? ch.data.datasets : [];
              const tf = document.getElementById('ins-trend-fold');
              return { host: (w && tf && tf.contains(w)) ? 'ins-trend-fold' : '', width: ch ? ch.width : 0,
                agentLines: sets.filter(function (d) { return d._agent; }).length, ref: sets.filter(function (d) { return d._ref; }).length,
                sw: vis(document.getElementById('ins-trend-scope')), basis: !!document.getElementById('ins-cards-chart-mode'),
                hostAgentsEmpty: !document.querySelector('#ins-agents-fold #ins-trend-wrap'),
                cal: vis(document.getElementById('ins-trend-calendar')),
                header: ((document.getElementById('ins-trend-header') || {}).textContent || '') };
            });
          };
          const wasOpen = await page.evaluate(function () { const f = document.getElementById('ins-trend-fold'); const o = f.open; f.open = true; return o; });
          await page.waitForTimeout(800);
          const m1 = await read();
          await page.evaluate(function () { document.querySelector('#ins-trend-scope .seg-btn[data-scope="agent"]').click(); });
          await page.waitForTimeout(700);
          const m2 = await read();
          await page.evaluate(function () { document.querySelector('#ins-trend-scope .seg-btn[data-scope="team"]').click(); });
          await page.waitForTimeout(700);
          const m3 = await read();
          // Team total may be on Line or on Calendar here (an earlier step
          // picks one): By agent always draws the lines, and Team total must
          // come back exactly as it was left.
          record(role + ': MD3 the Trends fold holds the one chart; the switch draws By agent (agent lines + the team reference) and back; the Agents fold has no Trend basis',
            m1.host === 'ins-trend-fold' && m1.sw && (m1.width > 0 || m1.cal) && m1.agentLines === 0 && m1.hostAgentsEmpty && !m1.basis
              && m2.agentLines >= 2 && m2.ref === 1 && m2.width > 0 && !m2.cal && /by agent/.test(m2.header) && m2.host === 'ins-trend-fold'
              && m3.agentLines === 0 && m3.header === m1.header && m3.cal === m1.cal && (m3.width > 0) === (m1.width > 0),
            JSON.stringify({ m1: m1, m2: m2, m3: m3 }));
          if (!wasOpen) await page.evaluate(function () { document.getElementById('ins-trend-fold').open = false; });
          await page.waitForTimeout(300);
        }
        record(role + ': UX-2 Agents leads the report as an open fold, then Queue health, Team detail, Trend',
          ux2.inOrder && ux2.agentsOpen && !!ux2.agentsHead, JSON.stringify({ inOrder: ux2.inOrder, open: ux2.agentsOpen, head: ux2.agentsHead }));
        record(role + ': UX-2 no brief for a manager, and the headline banner stays',
          !ux2.briefVisible && (ux2.headlineShown || !ux2.headlineHasText),
          JSON.stringify({ brief: ux2.briefVisible, headline: ux2.headlineShown, text: ux2.headlineHasText }));
      }
    }

    // F10: the escalations nav badge used to be append-only, so every render
    // path that re-ran it could stack a second count onto the tab. Reload the
    // list (each mutation reloads it too) and assert the badge stays singular.
    {
      await page.click('#escalations-btn');
      await page.waitForTimeout(1800);
      const refresh = page.locator('#esc-refresh-btn');
      if (await refresh.count()) { await refresh.click(); await page.waitForTimeout(1800); }
      const badges = await page.locator('#escalations-btn .nav-count-badge').count();
      record(role + ': escalation badge never duplicates on reload', badges <= 1,
        'badge spans=' + badges);
      // 2a: the admin Delete control is an admin SURFACE -- a manager's
      // cards must not carry it at all (drive-admin exercises the admin side).
      const delCtl = await page.locator('.esc-delete').count();
      record(role + ': escalation Delete control ' + (role === 'admin' ? 'present for admin' : 'ABSENT for manager'),
        role === 'admin' ? delCtl > 0 : delCtl === 0, 'controls=' + delCtl);
    }

    // The all-departments QCD report (its fixture payload is new in F7).
    const qcdBtn = page.locator('#ov-qcd-alldept-btn');
    if (await qcdBtn.count()) {
      await page.click('#overview-btn');
      await page.waitForTimeout(1200);
      await qcdBtn.click();
      await page.waitForTimeout(2500);
      const rows = await page.locator('tr.qcd-expandable').count();
      record(role + ': all-dept QCD report renders expandable rows', rows > 0, 'rows=' + rows);
    }

    // View-as-manager (admin only). Added after the department selector was
    // found throwing a ReferenceError in production -- no automated check had
    // ever OPERATED a header control, so any of them could have been broken the
    // same way and nobody would have known. This is the other admin control
    // with real behavior behind it: it must not throw, it must hide the
    // admin-only surfaces, and it must be reversible.
    const viewAs = page.locator('#view-as-select');
    if (role === 'admin' && await viewAs.count()) {
      const errsBefore = errors.length;
      const opts = await page.evaluate(() =>
        Array.from(document.querySelectorAll('#view-as-select option'))
          .map((o) => o.value).filter(Boolean));
      if (opts.length) {
        await page.selectOption('#view-as-select', opts[0]);
        await page.waitForTimeout(1500);
        const inPreview = await page.evaluate(() => ({
          flag: document.body.getAttribute('data-view-as'),
          // An admin-only surface that should now be hidden. Measured as
          // RENDERED visibility, not a class -- a class with no rule behind it
          // is how the sub-queue scope tab shipped with no visual state at all.
          adminTabVisible: (function () {
            const el = document.querySelector('.header-menu[data-admin-only], [data-admin-only]');
            return !!(el && el.offsetParent !== null);
          })(),
        }));
        record('admin: view-as enters manager preview', inPreview.flag === 'manager',
          'data-view-as=' + inPreview.flag);
        record('admin: view-as hides the admin-only surfaces',
          !inPreview.adminTabVisible);
        const ux2Preview = await page.evaluate(function () {
          const b = document.getElementById('ins-brief');
          const h = document.getElementById('ins-headline');
          // View-as can leave the dept page, so measure the CSS outcome (the
          // computed display), not on-screen visibility.
          const shown = function (el) { return !!el && getComputedStyle(el).display !== 'none'; };
          // Step 3: the accordion's sections go back home for the manager layout.
          const home = ['ins-agents-fold', 'ins-trend-fold', 'ins-team-detail'].every(function (id) {
            const el = document.getElementById(id);
            return !el || !(b && b.contains(el));
          });
          return { brief: shown(b), headline: shown(h), headlineText: !!(h && h.textContent.trim()), home: home };
        });
        record('admin: view-as hides the UX-2 brief, brings the headline back and puts every section home',
          !ux2Preview.brief && (ux2Preview.headline || !ux2Preview.headlineText) && ux2Preview.home, JSON.stringify(ux2Preview));
        await page.selectOption('#view-as-select', '');
        await page.waitForTimeout(1500);
        const exited = await page.evaluate(() => document.body.getAttribute('data-view-as'));
        record('admin: leaving view-as restores the admin view', !exited,
          'data-view-as=' + exited);
        record('admin: view-as does not throw', errors.length === errsBefore,
          errors.slice(errsBefore).join(' | ').slice(0, 140));
      }
    }

    const unmocked = await page.evaluate(() => (window.__HARNESS__ || {}).unmocked || []);
    const unexpected = unmocked.filter((n) => !UNMOCKED_OK.has(n));
    record(role + ': no unexpected unmocked RPCs', unexpected.length === 0,
      Array.from(new Set(unexpected)).join(', '));

    const realErrors = errors.filter((e) => !/favicon|Failed to load resource|ERR_FILE_NOT_FOUND/i.test(e));
    record(role + ': no page/console errors', realErrors.length === 0,
      Array.from(new Set(realErrors)).slice(0, 4).join(' | '));

    await page.close();

    await phonePass(browser, role);   // CL-9
    await historyPass(browser, role); // CL-23
    await ytdBootPass(browser, role); // F47
    await md4Pass(browser, role); // MD4: F-a, F-b, the prefs heal
    await qhPass(browser, role);  // QH1-QH4: the stacked queue chart, violation marks, the fold row, the default view
    await ovDefaultPinsPass(browser, role); // Step 2 #6
    await deepLinkPass(browser, role);      // CCX-2 / CCX-8
  }

  await browser.close();
  const failed = results.filter((r) => !r.pass);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  if (failed.length) {
    console.log('\nFAILED:');
    failed.forEach((f) => console.log('  - ' + f.name + (f.detail ? ': ' + f.detail : '')));
  }
  process.exit(failed.length ? 1 : 0);
})();
