'use strict';
/**
 * ASSERTING driver for the My Department outbound columns and the Team
 * Outbound side panel (Batch D). Step 3 (owner 2026-10-16): inbound and
 * outbound are TOGETHER by default for the admin -- the three-way Inbound |
 * Outbound | Both switch became one "Show outbound columns" toggle (on =
 * Both, off = the classic inbound table); the Outbound-only view is retired.
 *
 * The outbound view is a second table rendered over the same page state, so
 * the failures worth catching are the ones only a browser shows: the wrong
 * table visible, totals that do not match the payload, the inbound panel
 * painting back over the outbound view, the switch leaking to a manager or
 * surviving view-as-manager, and the inline agent panel (Batch B) not
 * opening from the new rows.
 *
 * Run: node drive-deptoutbound.js   (after gen-payloads + build-harness)
 */
const path = require('path');
const { chromium } = require('playwright');
const { launchOptions } = require('./chromium-path');

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail: detail || '' });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  -- ' + detail : ''));
}

async function skipTour(page) {
  await page.addInitScript(() => {
    localStorage.setItem('cdr.tour.done', '1');
    localStorage.setItem('cdr.ins.intro.v1', '1');
  });
}

async function openDept(page, meta) {
  await page.click('#my-dept-btn');
  await page.waitForTimeout(1500);
  await page.fill('#from-date', meta.from30);
  await page.fill('#to-date', meta.latest);
  await page.click('#refresh-btn');
  await page.waitForTimeout(2500);
}

(async () => {
  const meta = require('./payloads/meta.json');
  const ob = require('./payloads/dept-outbound-30d.json');
  const browser = await chromium.launch(launchOptions());
  const errors = [];

  // ---- manager: the 6c release (owner 2026-12-02) -- the switch, own dept ---
  {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('pageerror', (e) => errors.push('manager pageerror: ' + e.message));
    await skipTour(page);
    await page.addInitScript(() => { localStorage.setItem('cdr.dept.direction', 'both'); });
    await page.goto('file://' + path.join(__dirname, 'site', 'index-manager.html'));
    await page.waitForTimeout(2500);
    await openDept(page, meta);
    const st = await page.evaluate(() => ({
      sw: getComputedStyle(document.getElementById('dept-dir-switch')).display,
      directBtn: (function () { var b = document.querySelector('#dept-dir-switch [data-dir-pick="direct"]');
        return !!b && getComputedStyle(b).display !== 'none'; })(),
      inShown: getComputedStyle(document.getElementById('agents-in-wrap')).display !== 'none',
      obShown: getComputedStyle(document.getElementById('agents-ob-wrap')).display !== 'none',
      called: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDeptOutboundSummary').length,
    }));
    record('manager (6c + DRL-1 released): the direction switch shows, with its Direct button',
      st.sw !== 'none' && st.directBtn, JSON.stringify({ sw: st.sw, direct: st.directBtn }));
    // P7 (#94): a manager sees the attendance beside the per-day figure of an
    // agent with partial days -- the mark, never the reason.
    {
      const s30m = require('./payloads/summary-30d.json');
      const want = s30m.rows.filter((r) => r.agent === meta.pdAgent)[0];
      const attM = await page.evaluate((name) => {
        const row = Array.from(document.querySelectorAll('#agents tbody tr, #agents-tbody tr, tr[data-agent]'))
          .find((r) => (r.getAttribute('data-agent') || '') === name && r.offsetParent !== null);
        const a = row ? row.querySelector('.ans-att, .att-line') : null;
        const others = Array.from(document.querySelectorAll('.ans-att, .att-line')).filter((x) => x.offsetParent !== null).length;
        return { found: !!row, text: a ? a.textContent.trim() : '', title: a ? a.getAttribute('title') : '', shown: others,
          per: row ? ((row.querySelector('.ans-perday, .lb-sub') || {}).textContent || '').trim() : '' };
      }, meta.pdAgent);
      record('P7: a manager sees the attendance beside the per-day figure of the agent with partial days, and only there',
        attM.found && new RegExp('^' + String(want.daysCredited).replace('.', '\\.') + ' of \\d+ workdays, 2 partial$').test(attM.text)
          && attM.shown === 1 && attM.per.indexOf(want.ansPerDay.toFixed(1) + ' ans/day') !== -1,
        JSON.stringify({ attM: attM, want: [want.daysCredited, want.ansPerDay] }));
      record('P7: the tooltip lists the marked days and their share -- never the reason',
        /^Partial days: /.test(attM.title) && /0\.5 day/.test(attM.title) && /0\.25 day/.test(attM.title)
          && !/Training|Leave|Meeting|Partial shift/.test(attM.title + attM.text), attM.title);
    }
    {
      // P8 (#94): Insights compares an agent's VOLUME with the team per
      // CREDITED day. The fixture marks two part days for one agent, so the
      // payload's own figures are the expectation.
      // Open the agents and team-detail sections (a brief row for the admin
      // trial, a plain fold otherwise).
      for (const sid of ['ins-agents-fold', 'ins-team-detail']) {
        await page.evaluate((id) => {
          const el = document.getElementById(id); if (!el) return;
          const slot = el.closest('.ins-brief-slot');
          if (slot) {
            const btn = document.querySelector('#ins-brief .ins-brief-row[data-brief-key="' + slot.getAttribute('data-brief-slot') + '"]');
            if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
          } else if (!el.open) { el.open = true; }
        }, sid);
        await page.waitForTimeout(900);
      }
      const insP = require('./payloads/insights.json');
      const metaP = require('./payloads/meta.json');
      const basis = insP.meta.teamAvgBasis;
      const pdCard = insP.agentData.filter((a) => a.name === metaP.pdAgent)[0];
      const p8 = await page.evaluate((agent) => {
        const cardEl = document.querySelector('[data-ins-agent="' + agent + '"]');
        const chart = document.getElementById('ins-cards-chart');
        const share = document.getElementById('ins-share-tally');
        const rowEl = share ? Array.from(share.querySelectorAll('.ins-share-row')).find((r) => (r.getAttribute('title') || '').indexOf(agent + ':') === 0) : null;
        return {
          chip: cardEl ? ((cardEl.querySelector('.cr-vs-team') || {}).textContent || '') : null,
          bars: cardEl ? Array.from(cardEl.querySelectorAll('.ins-cbar-row[data-perday]')).map((r) => r.getAttribute('title')) : [],
          val: cardEl ? Array.from(cardEl.querySelectorAll('.ins-cbar-row[data-perday] .ins-cbar-val')).map((v) => v.textContent.trim()) : [],
          att: cardEl ? ((cardEl.querySelector('.ins-card-att') || {}).textContent || '') : '',
          attShown: document.querySelectorAll('.ins-card-att').length,
          basis: chart ? chart.getAttribute('data-basis') : null,
          bench: share ? share.getAttribute('data-benchmark') : null,
          shareTitle: rowEl ? rowEl.getAttribute('title') : '',
          reason: /Training|Leave/.test((document.getElementById('dept-insights-region') || document.body).innerHTML),
        };
      }, metaP.pdAgent);
      const ansPd = (pdCard.metrics.answered.val / pdCard.days.credited).toFixed(1);
      const teamPd = (basis.answered / basis.agentDays).toFixed(1);
      record('P8: an Insights card compares answered PER CREDITED DAY with the team, the count beside the bar unchanged',
        !!p8.chip && p8.chip.indexOf(ansPd + ' vs ' + teamPd + ' ans/day') !== -1
          && p8.bars.length === 2 && p8.bars[0].indexOf(ansPd + ' a day worked (team avg ' + teamPd + ' a day)') !== -1
          && p8.val[0] === String(pdCard.metrics.answered.val),
        JSON.stringify({ chip: p8.chip, bars: p8.bars, val: p8.val, want: [ansPd, teamPd] }));
      record('P8: the card of the agent with partial days says so, and only that card; no reason anywhere',
        p8.att === pdCard.days.credited + ' of ' + (p8.att.match(/of (\d+) workdays/) || [])[1] + ' workdays, ' + pdCard.days.partial + ' partial'
          && p8.attShown === 1 && !p8.reason, JSON.stringify({ att: p8.att, shown: p8.attShown, reason: p8.reason }));
      record('P8: the gap chart is on the per-day basis and the call-share benchmark is each agent\'s share of the days worked',
        p8.basis === 'per-day' && p8.bench === 'days'
          && p8.shareTitle.indexOf('share of the days worked (' + pdCard.days.credited + ' of ' + basis.agentDays + ' agent-days') !== -1,
        JSON.stringify({ basis: p8.basis, bench: p8.bench, title: p8.shareTitle }));
      // Owner 2026-11-16: (1) an agent's own vs-prior badges on COUNTS compare
      // per credited day; (2) an agent on the team-average exclusion list is
      // not measured against the team -- "exempt", no team markers, no gap
      // bar; (3) the % Ans marker is the same manager-excluded team as the
      // count bars.
      const exName = (basis.excluded || [])[0];
      const v2 = await page.evaluate((arg) => {
        const card = (n) => document.querySelector('[data-ins-agent="' + n + '"]');
        const pd = card(arg.pd), ex = card(arg.ex);
        const badge = (row) => { const b = row ? row.querySelector('.ins-cbar-delta .pr-delta') : null;
          return b ? { basis: b.getAttribute('data-basis') || '', title: b.getAttribute('title') || '' } : null; };
        const rows = pd ? Array.from(pd.querySelectorAll('.ins-cbar-row')) : [];
        const canvas = document.getElementById('ins-cards-chart');
        const chart = (canvas && window.Chart && Chart.getChart) ? Chart.getChart(canvas) : null;
        return {
          pdBadges: rows.map(badge),
          pctTitle: rows[0] ? rows[0].getAttribute('title') : '',
          pdMarkers: pd ? pd.querySelectorAll('.ins-cbar-team').length : -1,
          exChip: ex ? ((ex.querySelector('.ins-share-exempt') || {}).textContent || '') : null,
          exTeamChip: ex ? !!ex.querySelector('.cr-vs-team') : null,
          exMarkers: ex ? ex.querySelectorAll('.ins-cbar-team').length : -1,
          exTitles: ex ? Array.from(ex.querySelectorAll('.ins-cbar-row')).map((r) => r.getAttribute('title')) : [],
          gapExempt: canvas ? canvas.getAttribute('data-exempt') : null,
          gapLabels: chart ? chart.data.labels.slice() : null,
          gapNote: chart && chart.options.plugins.title ? [chart.options.plugins.title.display, chart.options.plugins.title.text] : null,
        };
      }, { pd: metaP.pdAgent, ex: exName });
      const pdPrior = pdCard.daysPrior || {};
      record('vs-prior: the count badges on an agent\'s card compare PER DAY WORKED (their credited days in each window); the rate badge does not',
        v2.pdBadges.length === 3 && v2.pdBadges[0] && v2.pdBadges[0].basis === ''
          && v2.pdBadges[1] && v2.pdBadges[1].basis === 'worked' && v2.pdBadges[2] && v2.pdBadges[2].basis === 'worked'
          && v2.pdBadges[1].title.indexOf('(' + pdCard.days.credited + ' vs ' + pdPrior.credited + ' credited days') !== -1,
        JSON.stringify({ badges: v2.pdBadges, days: [pdCard.days.credited, pdPrior.credited] }));
      record('exempt: an agent on the team-average exclusion list gets "exempt" in place of the team chip and no team markers; everyone else keeps theirs',
        !!exName && v2.exChip === 'exempt' && v2.exTeamChip === false && v2.exMarkers === 0 && v2.pdMarkers === 3
          && v2.exTitles.length === 3 && v2.exTitles.every((t) => t.indexOf('team avg') === -1), JSON.stringify(v2));
      record('exempt: the gap chart leaves them out and says so under the chart',
        v2.gapExempt === exName && !!v2.gapLabels && v2.gapLabels.indexOf(exName) === -1 && v2.gapLabels.indexOf(metaP.pdAgent) !== -1
          && !!v2.gapNote && v2.gapNote[0] === true && v2.gapNote[1] === 'Not shown: ' + exName + ' (excluded from the team benchmark)',
        JSON.stringify({ exempt: v2.gapExempt, labels: v2.gapLabels, note: v2.gapNote }));
      const deptPct = Number(insP.teamStats.pct.val).toFixed(1), basePct = Number(basis.pct).toFixed(1);
      record('the % Ans marker is the manager-excluded team rate (the count bars\' team), not the department rate',
        v2.pctTitle.indexOf('(team avg ' + basePct + '%)') !== -1 && deptPct !== basePct,
        JSON.stringify({ title: v2.pctTitle, dept: deptPct, basis: basePct }));
    }

    const tdcM = await page.evaluate(() => { const el = document.getElementById('dept-team-direct');
      return { shown: !!el && getComputedStyle(el).display !== 'none',
               called: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallReport').length,
               keys: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallReport')
                 .map((c) => [(c.args[0] || {}).department, (c.args[0] || {}).from, (c.args[0] || {}).to].join('|')) }; });
    // TDC-1: ONE request per department + window (a window the page moved to is a new one).
    record('manager (DRL-1 released): the Team Direct Calls card shows, with one direct-call request per department + window',
      tdcM.shown && tdcM.called >= 1 && new Set(tdcM.keys).size === tdcM.called, JSON.stringify(tdcM));
    record('manager (6c released): a stored "Inbound + outbound" preference shows the outbound columns and fetches them',
      !st.inShown && st.obShown && st.called > 0, JSON.stringify(st));
    // MFC-4 (scan F9): the panel's button takes a manager to the Direct view of
    // the agent table -- never the admin-only report modal.
    {
      const before = await page.evaluate(() => ({ label: (document.getElementById('tdc-open-report') || {}).textContent || '',
        dir: document.body.getAttribute('data-dir') }));
      await page.evaluate(() => document.getElementById('tdc-open-report').click());
      await page.waitForTimeout(900);
      const after = await page.evaluate(() => ({
        modal: getComputedStyle(document.getElementById('direct-call-modal')).display !== 'none',
        dir: document.body.getAttribute('data-dir'),
        rows: document.querySelectorAll('#agents-dc-tbody tr[data-agent]').length,
        dcShown: (function () { var t = document.getElementById('agents-dc-tbody'); return !!t && t.getBoundingClientRect().height > 0; })() }));
      record('MFC-4: for a manager "Show in the agent table" opens the Direct view on this page, not the admin modal',
        before.label === 'Show in the agent table' && before.dir !== 'direct' && !after.modal && after.dir === 'direct' && after.rows > 0 && after.dcShown,
        JSON.stringify({ before: before, after: after }));
      // DWC-1 is admin-only; DDS-2 is not.
      await page.evaluate(() => document.querySelector('#agents-dc-tbody tr[data-agent]').click());
      await page.waitForTimeout(1200);
      const mg = await page.evaluate(() => ({
        heads: document.querySelectorAll('#agents-dc-table > thead > tr:last-child > th').length,
        who: document.querySelectorAll('.dcw-cell').length, note: !!(document.getElementById('agents-dc-who') || {}).offsetParent,
        asked: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallerDepts').length,
        d: (Array.from(document.querySelectorAll('#ap-panel [data-ap-line="D"]')).pop() || {}).textContent || '' }));
      record('DWC-1: a manager\'s Direct view has no who-called columns or line, and never asks for them',
        mg.heads === 6 && !mg.who && !mg.note && mg.asked === 0, JSON.stringify(mg));
      record('DDS-2: a manager\'s day boxes carry the direct line too', /^D: \d+ ans/.test(mg.d), mg.d);
      await page.evaluate(() => document.querySelector('#agents-dc-tbody tr[data-agent]').click());
      await page.waitForTimeout(500);
      await page.click('#dept-dir-switch [data-dir-pick="both"]');
      await page.waitForTimeout(600);
    }
    // 6c released: the stored preference opened the outbound columns; the
    // Transfer % checks below read the INBOUND table, so pick it first.
    await page.click('#dept-dir-switch [data-dir-pick="in"]');
    await page.waitForTimeout(800);
    // Owner 2026-10-22: the CSR manager's table carries Transfer % -- the same
    // data the Transfer % tile already shows them -- and sorting by it sinks
    // an agent with no transfer row in BOTH directions.
    // CSR's own group: the combined view sorts WITHIN each department.
    const order = async () => page.evaluate(() => Array.from(document.querySelectorAll('#agents-tbody tr[data-agent][data-dept="CSR"]')).map((r) => r.getAttribute('data-agent')));
    const thShown = await page.evaluate(() => { const th = document.querySelector('#agents-table thead th[data-sort="transferPct"]');
      return !!th && getComputedStyle(th).display !== 'none'; });
    record('manager: the CSR table shows the Transfer % column', thShown);
    await page.click('#agents-table thead th[data-sort="transferPct"]'); await page.waitForTimeout(300);
    const o1 = await order();
    await page.click('#agents-table thead th[data-sort="transferPct"]'); await page.waitForTimeout(300);
    const o2 = await order();
    record('manager: sorting by Transfer % keeps an agent with no transfer row last, either way',
      o1.length > 2 && o1[o1.length - 1] === 'Robin Choudhury' && o2[o2.length - 1] === 'Robin Choudhury'
        && o1[0] !== o2[0], o1.join(',') + ' | ' + o2.join(','));
    await page.close();
  }

  // ---- admin ------------------------------------------------------------
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await skipTour(page);
  await page.goto('file://' + path.join(__dirname, 'site', 'index-admin.html'));
  await page.waitForTimeout(2500);
  await openDept(page, meta);

  const view = () => page.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return !!el && getComputedStyle(el).display !== 'none'; };
    return {
      dir: document.body.getAttribute('data-dir'),
      inShown: vis('agents-in-wrap'), obShown: vis('agents-ob-wrap'),
      rings: vis('dept-team-rings'), tob: vis('dept-team-outbound'),
      rows: document.querySelectorAll('#agents-ob-tbody tr[data-agent]').length,
      heads: Array.from(document.querySelectorAll('#agents-ob-thead tr:not(.lb-groups) th')).map((t) => t.textContent.replace(/[▲▼▽]/g, '').trim()),
      total: (document.querySelector('#agents-ob-tfoot tr') || {}).textContent || '',
      note: (document.getElementById('agents-ob-note') || {}).textContent || '',
      noteShown: vis('agents-ob-note'),
      info: (document.getElementById('dqe-table-info') || { getAttribute: () => '' }).getAttribute('title') || '',
      infoShown: vis('dqe-table-info'),
      dcShown: vis('agents-dc-wrap'),
      dcRows: document.querySelectorAll('#agents-dc-tbody tr[data-agent]').length,
      tdc: vis('dept-team-direct'),
      tobRows: document.querySelectorAll('#tob-tbody tr.trp-row').length,
      tobTiles: (document.getElementById('tob-tiles') || {}).textContent || '',
      tobBar: Array.from(document.querySelectorAll('#tob-tiles .ob-obar-seg'))
        .reduce((a, x) => a + parseFloat(x.style.flexGrow || (x.style.flex || '').split(' ')[0]), 0),
    };
  });

  // DV-1: the segmented switch.
  const pick = async (d) => { await page.click('#dept-dir-switch [data-dir-pick="' + d + '"]'); await page.waitForTimeout(900); };
  const pressed = (d) => page.getAttribute('#dept-dir-switch [data-dir-pick="' + d + '"]', 'aria-pressed');

  let v = await view();
  record('admin: inbound AND outbound together is the default view (Step 3)',
    v.dir === 'both' && v.obShown && !v.inShown, JSON.stringify(v).slice(0, 120));
  record('DV-1: "Inbound + outbound" reads pressed, the other three not',
    (await pressed('both')) === 'true' && (await pressed('in')) === 'false' && (await pressed('out')) === 'false' && (await pressed('direct')) === 'false');
  // LB-2 (owner 2026-10-28): one header per column, each sorting by click.
  record('LB-2: the headers are Agent, Answered / missed, Ans %, Connected / not, Conn %, Talk · avg, Transfer %',
    JSON.stringify(v.heads) === JSON.stringify(['Agent', 'Answered / missed', 'Ans %', 'Connected / not', 'Conn %', 'Talk · avg', 'Transfer %']), v.heads.join(' | '));
  {
    // AC-2 (owner 2026-11-04): the Talk cell carries each direction's average.
    const tk = await page.evaluate(() => {
      const r = Array.from(document.querySelectorAll('#agents-ob-tbody tr[data-agent]'))
        .find((t) => t.querySelector('.lb-talk-in') && t.querySelector('.lb-talk-out .lb-att'));
      return r ? { inn: r.querySelector('.lb-talk-in').textContent.replace(/\s+/g, ' ').trim(),
        out: r.querySelector('.lb-talk-out').textContent.replace(/\s+/g, ' ').trim() } : null;
    });
    record('AC-2: the Talk cell shows total talk and the average per call, inbound and outbound',
      !!tk && /in · avg \d+:\d{2}:\d{2}$/.test(tk.inn) && /out · avg \d+:\d{2}:\d{2}$/.test(tk.out), JSON.stringify(tk));
    // AC-1: at desktop width the header row rides the page under the controls strip.
    await page.evaluate(() => window.scrollTo(0, 0));
    const before = await page.evaluate(() => document.querySelector('#agents-ob-thead tr:not(.lb-groups) th').getBoundingClientRect().top);
    await page.evaluate(() => { const t = document.getElementById('agents-ob-table'); window.scrollTo(0, t.getBoundingClientRect().top + window.scrollY + 200); });
    await page.waitForTimeout(300);
    const st = await page.evaluate(() => {
      const th = document.querySelector('#agents-ob-thead tr:not(.lb-groups) th');
      const strip = document.querySelector('#dept-page .controls');
      return { th: Math.round(th.getBoundingClientRect().top), strip: Math.round(strip.getBoundingClientRect().bottom),
        wrapOverflow: getComputedStyle(document.getElementById('agents-ob-wrap')).overflowX };
    });
    record('AC-1: scrolled past the table top, its header row sticks just under the dept controls strip',
      st.wrapOverflow === 'visible' && Math.abs(st.th - st.strip) <= 2 && before > st.th, JSON.stringify(Object.assign({ before: Math.round(before) }, st)));
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  {
    // Owner 2026-10-22: layout B carries Transfer % too (CSR), one value per
    // agent, the same figure the classic table shows.
    const sum30 = require('./payloads/summary-30d.json');
    const dev = ((sum30.csrTransfer || {}).agents || []).find((a) => a.agent === 'Dev Patel');
    const xb = await page.evaluate(() => {
      const heads = Array.from(document.querySelectorAll('#agents-ob-thead tr:not(.lb-groups) th'));
      const idx = heads.findIndex((th) => /^Transfer %/.test(th.textContent.trim()));
      const row = document.querySelector('#agents-ob-tbody tr[data-agent="Dev Patel"]');
      return { idx: idx, cell: (row && idx >= 0 && row.cells[idx]) ? row.cells[idx].textContent.trim() : null };
    });
    record('a Transfer % column shows each agent\'s rate', xb.idx > 0 && !!dev && xb.cell === dev.pct.toFixed(1) + '%',
      JSON.stringify(xb) + ' want ' + (dev ? dev.pct : '?'));
  }
  {
    const shown = await page.evaluate(() => Array.from(document.querySelectorAll('#agents-ob-tbody tr[data-agent]')).map((r) => r.getAttribute('data-agent')));
    const missing = ob.agents.map((a) => a.agent).filter((a) => shown.indexOf(a) === -1);
    record('every agent the outbound payload carries has a row', !missing.length, 'missing=' + missing.join(', '));
  }
  record('the total row shows the payload’s connected / not-connected totals',
    v.total.indexOf(ob.totals.obConnected + '/' + (ob.totals.obTotal - ob.totals.obConnected)) !== -1,
    v.total.slice(0, 120));
  record('the team per-day figure renders on the total row', v.total.indexOf(ob.totals.obPerDay + ' / day') !== -1,
    'want ' + ob.totals.obPerDay);
  record('AT-1: the table\'s ⓘ says what Connected means and that exports stay inbound; no standing note over the table',
    v.infoShown && /far end answered/.test(v.info) && /inbound table/.test(v.info) && !v.noteShown, JSON.stringify({ info: v.info.slice(0, 90), note: v.note }));
  record('the off-roster dialler is disclosed (in the ⓘ), not shown', /1 dialler/.test(v.info)
    && !(await page.locator('#agents-ob-tbody tr[data-agent="Off Roster Dialler"]').count()));
  record('Team Rings stays and Team Outbound shows beside it', v.rings && v.tob && v.tobRows === ob.agents.length,
    JSON.stringify({ tob: v.tob, rings: v.rings, rows: v.tobRows }));
  record('Team Outbound shows the payload total as a slim bar whose parts add up to it (SB-3)',
    v.tobTiles.indexOf(String(ob.totals.obTotal)) !== -1 && v.tobBar === ob.totals.obTotal, JSON.stringify({ text: v.tobTiles.slice(0, 60), bar: v.tobBar }));
  record('a parent view groups the rows with per-dept subtotals',
    (await page.locator('#agents-ob-tbody tr.subq-subtotal').count()) === (ob.deptGroups ? ob.deptGroups.length : 0));
  const overlap = await page.evaluate(() => {
    const a = document.getElementById('dept-team-rings').getBoundingClientRect();
    const b = document.getElementById('dept-team-outbound').getBoundingClientRect();
    return { aBottom: Math.round(a.bottom), bTop: Math.round(b.top) };
  });
  record('the two side panels never overlap', overlap.aBottom <= overlap.bTop + 1, JSON.stringify(overlap));
  // LB-2 (owner 2026-10-28, Option B): ONE line per agent -- an inbound bar
  // column and an outbound bar column, each on its own scale, each bar's
  // parts adding up to the counts beside it with the per-day pace under them.
  const lb = await page.evaluate(() => {
    const num = (x) => parseFloat(x.style.flexGrow || (x.style.flex || '').split(' ')[0]);
    const rows = Array.from(document.querySelectorAll('#agents-ob-tbody tr[data-agent]'));
    const cell = (td) => {
      const bar = td && td.querySelector('.lb-track .ob-obar');
      const w = bar ? parseFloat(bar.parentElement.style.width) : 0;
      const n = td && td.querySelector('.lb-n');
      return { segs: bar ? Array.from(bar.querySelectorAll('.ob-obar-seg')).map((x) => x.getAttribute('data-seg') + ':' + num(x)) : [],
        sum: bar ? Array.from(bar.querySelectorAll('.ob-obar-seg')).reduce((a, x) => a + num(x), 0) : 0,
        nums: n ? n.textContent.split('/').map(Number) : [], per: ((td && td.querySelector('.lb-sub')) || {}).textContent || '',
        width: w, tip: ((td && td.querySelector('.lb-cell')) || { getAttribute: () => '' }).getAttribute('title') || '' };
    };
    return {
      cells: rows[0] ? rows[0].querySelectorAll(':scope > td').length : 0,
      lines: document.querySelectorAll('#agents-ob-table .ob-line').length,
      groups: Array.from(document.querySelectorAll('#agents-ob-thead tr.lb-groups th.lb-g')).map((t) => t.textContent.replace(/\s+/g, ' ').trim()),
      heads: Array.from(document.querySelectorAll('#agents-ob-thead tr:not(.lb-groups) th[data-ob-sort]')).map((t) => t.getAttribute('data-ob-sort')),
      rows: rows.map((r) => { const tds = r.querySelectorAll(':scope > td');
        return { agent: r.getAttribute('data-agent'), inb: cell(tds[1]), out: cell(tds[3]) }; }),
    };
  });
  const rowsIn = lb.rows.filter((r) => r.inb.segs.length);
  const rowsOut = lb.rows.filter((r) => r.out.segs.length);
  record('LB-2: one line per agent -- 7 cells on CSR (agent, inbound, Ans %, outbound, Conn %, Talk, Transfer %), no IN / OUT lines',
    lb.cells === 7 && lb.lines === 0 && JSON.stringify(lb.heads) === JSON.stringify(['agent', 'inRung', 'answerRate', 'obTotal', 'obConnectRate', 'talkAll', 'transferPct']),
    JSON.stringify({ cells: lb.cells, lines: lb.lines, heads: lb.heads }));
  record('LB-2: a group row names each direction with its colour key',
    lb.groups.length === 2 && /^Inbound · rings\s*answered\s*missed$/i.test(lb.groups[0])
      && /^Outbound · placed\s*connected\s*rang out\s*brief ring\s*not recorded$/i.test(lb.groups[1]),
    JSON.stringify(lb.groups));
  record('LB-2: every inbound bar adds up to its answered / missed, with ans/day under it',
    rowsIn.length > 0 && rowsIn.every((r) => r.inb.sum === r.inb.nums[0] + r.inb.nums[1] && /ans\/day$/.test(r.inb.per)),
    JSON.stringify(rowsIn.slice(0, 2).map((r) => r.inb)));
  record('LB-2: every outbound bar is connected / rang out / brief / unknown adding up to connected + not, with / day under it',
    rowsOut.length > 0 && rowsOut.every((r) => r.out.sum === r.out.nums[0] + r.out.nums[1] && / \/ day$/.test(r.out.per)
      && r.out.segs.every((x) => /^(oconn|oreal|obrief|unk):/.test(x)) && /^oconn:/.test(r.out.segs[0])),
    JSON.stringify(rowsOut.slice(0, 2).map((r) => r.out.segs)));
  const maxW = (list, k) => Math.max.apply(null, list.map((r) => r[k].width));
  record('LB-2: each direction on its OWN scale -- the largest inbound and the largest outbound bar both fill the column',
    maxW(rowsIn, 'inb') === 100 && maxW(rowsOut, 'out') === 100, JSON.stringify({ in: maxW(rowsIn, 'inb'), out: maxW(rowsOut, 'out') }));

  // Batch F / LB-2: the rates carry the chips; the count changes are in the
  // bar's hover text, from the SAME INV-28 window the inbound E5 chips use.
  {
    const sum30 = require('./payloads/summary-30d.json');
    const pri = (require('./payloads/dept-outbound-windows.json'))[sum30.meta.priorFrom + '|' + sum30.meta.priorTo];
    const c = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#agents-ob-tbody tr[data-agent]')).filter((r) => r.querySelector('.ob-c'));
      return {
        perRow: rows.map((r) => r.querySelectorAll('.wow-chip').length),
        inBar: rows.map((r) => r.querySelectorAll('td.lb-bar-td .wow-chip').length).reduce((a, b) => a + b, 0),
        first: rows[0] ? { agent: rows[0].getAttribute('data-agent'), conn: Number(rows[0].querySelector('.ob-c').textContent),
          tip: rows[0].querySelector('.lb-cell--out').getAttribute('title') } : null,
        totals: document.querySelectorAll('#agents-ob-tfoot .wow-chip, #agents-ob-tbody tr.subq-subtotal .wow-chip').length,
      };
    });
    record('Batch F: the prior window is captured for this view', !!pri, sum30.meta.priorFrom + '|' + sum30.meta.priorTo);
    record('LB-2: each row chips its two rates (answered %, connected %) and no count', c.perRow.length > 0
      && c.perRow.every((n) => n === 2) && c.inBar === 0, JSON.stringify({ perRow: c.perRow, inBar: c.inBar }));
    const pa = pri && c.first && pri.agents.filter((a) => a.agent === c.first.agent)[0];
    const want = pa ? c.first.conn - pa.obConnected : NaN;
    const m = c.first && /vs the prior period: connected ([+−±])(\d+)/.exec(c.first.tip);
    const got = m ? (m[1] === '−' ? -Number(m[2]) : Number(m[2])) : NaN;
    record('LB-2: the outbound bar’s hover gives the connected change (current minus prior for that agent)',
      pa && got === want, (c.first && c.first.tip.slice(0, 160)) + ' want ' + want);
    record('Batch F: Total and subtotal rows carry no chips', c.totals === 0, 'chips=' + c.totals);
  }

  // LB-2: every header sorts by click and by keyboard.
  {
    const order = () => page.evaluate(() => {
      const out = [];
      for (const r of Array.from(document.querySelectorAll('#agents-ob-tbody tr'))) {
        if (r.classList.contains('subq-subtotal')) break;
        if (r.hasAttribute('data-agent')) out.push(r.getAttribute('data-agent'));
      }
      return out;
    });
    const mono = (vals) => vals.every((x, i) => i === 0 || (vals[i - 1] - x) * (vals[0] - vals[vals.length - 1] >= 0 ? 1 : -1) >= 0);
    const byAgent = {};
    ob.agents.forEach((a) => { byAgent[a.agent] = a.obTotal; });
    await page.click('#agents-ob-thead th[data-ob-sort="obTotal"]');
    await page.waitForTimeout(300);
    const o1 = await order();
    const placed = o1.map((a) => byAgent[a] || 0);
    const ariaOut = await page.getAttribute('#agents-ob-thead th[data-ob-sort="obTotal"]', 'aria-sort');
    record('LB-2: the outbound header sorts the group by placed, and says so',
      o1.length > 1 && mono(placed) && /ascending|descending/.test(ariaOut || ''), JSON.stringify({ order: o1, placed: placed, aria: ariaOut }));
    await page.focus('#agents-ob-thead th[data-ob-sort="inRung"]');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    const kb = await page.evaluate(() => ({ aria: (document.querySelector('#agents-ob-thead th[data-ob-sort="inRung"]') || { getAttribute: () => null }).getAttribute('aria-sort'),
      focus: !!document.activeElement && document.activeElement.getAttribute('data-ob-sort') === 'inRung' }));
    record('LB-2: the inbound header sorts by keyboard too and keeps the focus', /ascending|descending/.test(kb.aria || '') && kb.focus, JSON.stringify(kb));
    await page.click('#agents-ob-thead th[data-ob-sort="talkAll"]');
    await page.waitForTimeout(300);
    const talk = await page.evaluate(() => {
      const hms = (t) => { const p = (t || '').trim().split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : 0; };
      const out = [];
      for (const r of Array.from(document.querySelectorAll('#agents-ob-tbody tr'))) {
        if (r.classList.contains('subq-subtotal')) break;
        if (!r.hasAttribute('data-agent')) continue;
        const i = r.querySelector('.lb-talk-in'), o = r.querySelector('.lb-talk-out');
        out.push(hms(i ? i.firstChild.textContent : '') + hms(o ? o.firstChild.textContent : ''));
      }
      return out;
    });
    record('LB-2: Talk sorts by inbound + outbound talk together', talk.length > 1 && mono(talk), JSON.stringify(talk));
  }

  // Sorting by a column re-renders and keeps the rows.
  await page.click('#agents-ob-thead th[data-ob-sort="agent"]');
  await page.waitForTimeout(300);
  const firstGroup = await page.evaluate(() => {
    const out = [];
    for (const r of Array.from(document.querySelectorAll('#agents-ob-tbody tr'))) {
      if (r.classList.contains('subq-subtotal')) break;
      if (r.hasAttribute('data-agent')) out.push(r.getAttribute('data-agent'));
    }
    return out;
  });
  const sortedA = firstGroup.slice().sort((x, y) => x.localeCompare(y));
  const sortedD = sortedA.slice().reverse();
  record('sorting by Agent orders the rows within the group',
    firstGroup.length > 1 && (firstGroup.join('|') === sortedA.join('|') || firstGroup.join('|') === sortedD.join('|')),
    firstGroup.slice(0, 4).join(', '));

  // The inline agent panel opens from a row of the combined table too.
  await page.locator('#agents-ob-tbody tr[data-agent]').first().click();
  await page.waitForTimeout(900);
  const panel = await page.evaluate(() => {
    const p = document.getElementById('ap-panel');
    return { open: !!p, inOb: !!p && !!p.closest('#agents-ob-tbody') };
  });
  record('a combined-table row opens the inline agent panel beneath it', panel.open && panel.inOb, JSON.stringify(panel));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // ---- DV-1: the four views ------------------------------------------------
  await pick('in');
  v = await view();
  record('Inbound restores the original inbound table and Team Rings only; its ⓘ states the work window (WWP-2)',
    v.dir === 'in' && v.inShown && !v.obShown && !v.dcShown && v.rings && !v.tob && v.infoShown && /^Queue calls are counted from /.test(v.info) && !/far end/.test(v.info),
    JSON.stringify({ dir: v.dir, i: v.inShown, o: v.obShown, rings: v.rings, tob: v.tob, info: v.infoShown }));
  record('the Inbound button reads pressed', (await pressed('in')) === 'true' && (await pressed('both')) === 'false');
  let stored = await page.evaluate(() => localStorage.getItem('cdr.dept.direction'));
  record('the view persists per browser', stored === 'in', String(stored));
  await pick('out');
  v = await view();
  record('DV-1: Outbound shows the outbound-only table (Agent, Connected / not, Conn %, Talk · avg) and Team Outbound, not Team Rings',
    v.dir === 'out' && v.obShown && !v.inShown && !v.dcShown && !v.rings && v.tob
      && JSON.stringify(v.heads) === JSON.stringify(['Agent', 'Connected / not', 'Conn %', 'Talk · avg']),
    JSON.stringify({ dir: v.dir, heads: v.heads, rings: v.rings, tob: v.tob }));
  {
    // AC-4 (owner 2026-11-04): the Outbound view lists only agents who placed a call.
    const empt = await page.evaluate(() => Array.from(document.querySelectorAll('#agents-ob-tbody tr[data-agent]'))
      .filter((t) => !t.querySelector('.lb-cell--out')).map((t) => t.getAttribute('data-agent')));
    record('AC-4: no agent row without outbound calls in the Outbound view', empt.length === 0, empt.join(', '));
  }
  {
    const out = await page.evaluate(() => ({
      groups: Array.from(document.querySelectorAll('#agents-ob-thead tr.lb-groups th.lb-g')).map((t) => t.textContent.replace(/\s+/g, ' ').trim()),
      cells: (document.querySelector('#agents-ob-tbody tr[data-agent]') || { querySelectorAll: () => [] }).querySelectorAll(':scope > td').length,
      xfer: !!document.querySelector('#agents-ob-thead [data-ob-sort="transferPct"]'),
    }));
    record('DV-1: the Outbound view has one direction group, four cells a row and no Transfer %',
      out.groups.length === 1 && /^Outbound · placed/.test(out.groups[0]) && out.cells === 4 && !out.xfer, JSON.stringify(out));
  }
  record('DV-1: Outbound keeps the ⓘ', v.infoShown && /far end answered/.test(v.info), v.info.slice(0, 60));
  await pick('both');
  stored = await page.evaluate(() => localStorage.getItem('cdr.dept.direction'));
  v = await view();
  record('back to Inbound + outbound', v.dir === 'both' && v.obShown && !v.inShown && v.rings && v.tob && stored === 'both'
    && v.heads.length === 7, JSON.stringify({ dir: v.dir, stored: stored, heads: v.heads }));

  // ---- narrow viewport --------------------------------------------------
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(500);
  const over = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }));
  record('at 360 px the outbound view causes no horizontal page overflow', over.doc <= over.win + 1, JSON.stringify(over));

  // ---- hygiene ------------------------------------------------------------
  // drive-smoke's UNMOCKED_OK: getInboundHeatmap is Neon-backed and must hide
  // silently on failure, so its "unmocked" report is part of the audit.
  const unmocked = await page.evaluate(() => ((window.__HARNESS__ || {}).unmocked || [])
    .filter((n) => ['getInboundHeatmap', 'logReportUsage'].indexOf(n) === -1));
  record('no unmocked server calls during the walk', !unmocked.length, unmocked.join(', '));
  // ---- Refresh never duplicates an in-flight outbound request -------------
  // An explicit Refresh refetches the view (OB_VIEW_.key = null), and render()
  // can run obViewSync_ again before the reply lands: the request for a window
  // still in flight must not be sent a second time. A fresh page, in the order
  // a user takes: land with the columns off, turn them on, Refresh (twice).
  {
    const pr = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    pr.on('pageerror', (e) => errors.push('refresh pageerror: ' + e.message));
    await skipTour(pr);
    await pr.addInitScript(() => { localStorage.setItem('cdr.dept.direction', 'in'); });
    await pr.goto('file://' + path.join(__dirname, 'site', 'index-admin.html'));
    await pr.waitForTimeout(2500);
    await openDept(pr, meta);
    const beforeSwitch = await pr.evaluate(() => (window.__HARNESS__.calls || []).length);
    await pr.click('#dept-dir-switch [data-dir-pick="both"]');   // DV-1
    await pr.waitForTimeout(2500);
    // FO-3: the table and the Insights Outbound fold share ONE client store,
    // so the switch asks for each window once between them, not once each.
    {
      const sent = await pr.evaluate((n) => (window.__HARNESS__.calls || []).slice(n)
        .filter((c) => c.fn === 'getDeptOutboundSummary')
        .map((c) => (c.args && c.args[0]) ? c.args[0].from + '|' + c.args[0].to : '?'), beforeSwitch);
      const per = {};
      sent.forEach((k) => { per[k] = (per[k] || 0) + 1; });
      const both = await pr.evaluate(() => ({
        table: document.querySelectorAll('#agents-ob-tbody tr[data-agent]').length,
        fold: document.querySelectorAll('#ins-ob-kpis .ob-obar').length,   // SB-3: one split bar
      }));
      // Step 3: the brief's Outbound row loads both windows with the page, so
      // turning the columns on reads them from the same store -- at most one
      // ask per window (an explicit Refresh clears the store by design, and
      // the driver's own date-change load can land before its Refresh click).
      record('turning the columns on asks for each window at most once, and both render',
        Object.keys(per).every((k) => per[k] === 1) && both.table > 0 && both.fold === 1,
        JSON.stringify({ per: per, both: both }));
    }
    for (let round = 1; round <= 2; round++) {
      const before = await pr.evaluate(() => (window.__HARNESS__.calls || []).length);
      await pr.click('#refresh-btn');
      await pr.waitForTimeout(3000);
      const sent = await pr.evaluate((n) => (window.__HARNESS__.calls || []).slice(n)
        .filter((c) => c.fn === 'getDeptOutboundSummary')
        .map((c) => (c.args && c.args[0]) ? c.args[0].from + '|' + c.args[0].to : '?'), before);
      const per = {};
      sent.forEach((k) => { per[k] = (per[k] || 0) + 1; });
      record('Refresh #' + round + ' sends each outbound window ONCE (current + prior), never a duplicate in flight',
        Object.keys(per).length === 2 && Object.keys(per).every((k) => per[k] === 1), JSON.stringify(per));
      // CCX-3: the button also re-reads the sections that hold their own
      // answer per window -- Team Direct Calls and Callbacks stayed on their
      // pre-Refresh figures -- each ONCE.
      const extra = await pr.evaluate((n) => {
        const out = {};
        (window.__HARNESS__.calls || []).slice(n).forEach((c) => {
          if (c.fn === 'getDirectCallReport' || c.fn === 'getOutboundReport') out[c.fn] = (out[c.fn] || 0) + 1;
        });
        return out;
      }, before);
      record('CCX-3: Refresh #' + round + ' re-reads Team Direct Calls and Callbacks once each',
        extra.getDirectCallReport === 1 && extra.getOutboundReport === 1, JSON.stringify(extra));
    }
    await pr.close();
  }

  // ---- D3 + TDC-1 (owner 2026-11-02): Team Direct Calls, the admin side panel
  // and DV-1's Direct view, ONE request between them ----------------------
  {
    const d30 = require('./payloads/direct-30d.json');
    const card = await page.evaluate(() => {
      const el = document.getElementById('dept-team-direct');
      const calls = (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallReport').map((c) => c.args[0]);
      const shown = (id) => { const x = document.getElementById(id); return !!x && getComputedStyle(x).display !== 'none'; };
      return { shown: !!el && getComputedStyle(el).display !== 'none', tag: el ? el.tagName : '',
               calls: calls, page: { from: document.getElementById('from-date').value, to: document.getElementById('to-date').value },
               date: (document.getElementById('tdc-date') || {}).textContent || '',
               note: (document.getElementById('tdc-note') || {}).textContent || '',
               skel: shown('tdc-loading'), err: shown('tdc-error'), busy: el ? el.getAttribute('aria-busy') : '',
               bars: Array.from(document.querySelectorAll('#tdc-tiles .ob-obar')).map((b) => Array.from(b.querySelectorAll('.ob-obar-seg'))
                 .reduce((a, x) => a + parseFloat(x.style.flexGrow || (x.style.flex || '').split(' ')[0]), 0)),
               rows: document.querySelectorAll('#tdc-tbody tr.trp-row').length,
               tally: document.querySelectorAll('#tdc-tbody .trp-tally .tly').length,
               legend: !!document.querySelector('#tdc-tiles .tdc-key') && document.querySelectorAll('#tdc-tiles .tdc-key .tly').length === 3,
               key: ((document.querySelector('#tdc-tiles .tdc-key') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
               head: ((document.querySelector('#tdc-tiles .tdc-split-head') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
               more: Array.from(document.querySelectorAll('#tdc-tiles .tdc-more-row')).map((r) => r.querySelector('dt').textContent + ' = ' + r.querySelector('dd').textContent),
               unit: ((document.getElementById('tdc-unit') || {}).textContent || '').trim(),
               pcts: Array.from(document.querySelectorAll('#tdc-tbody tr.trp-row td:last-child')).map((c) => c.textContent.trim()),
               wrapW: (function () { const w = document.getElementById('tdc-table-wrap'); return w ? [w.scrollWidth, w.clientWidth] : null; })(),
               layout: (function () { const t = document.querySelector('#dept-team-direct .trp-table'); return t ? getComputedStyle(t).tableLayout : ''; })() };
    });
    // It loads with the page now, so the landing window (before openDept set
    // the 30 days) was fetched too: count the requests for THIS window.
    const mine = card.calls.filter((c) => c.from === card.page.from && c.to === card.page.to);
    const c0 = mine[0] || {};
    record('TDC-1: Team Direct Calls is a panel (not a fold) that loaded with the page -- ONE request for this window, this dept',
      card.shown && card.tag === 'DIV' && mine.length === 1 && c0.department === 'CSR' && card.date.indexOf(card.page.from) === 0,
      JSON.stringify({ tag: card.tag, calls: card.calls, date: card.date }));
    record('TDC-1: loaded -- no skeleton, no error, not busy; the bar adds up; a row per agent with a tally and the colour key',
      !card.skel && !card.err && card.busy === 'false' && card.bars.length === 1
        && card.bars[0] === d30.kpis.ibAnswered + d30.kpis.ibMissedFree + d30.kpis.ibMissedBusy
        && card.rows === d30.agents.length && card.tally > 0 && card.legend,
      JSON.stringify({ skel: card.skel, err: card.err, busy: card.busy, bars: card.bars, rows: card.rows, tally: card.tally }));
    // P4 (owner 2026-11-13): one headline + one bar; the key line names the
    // colours and the two counts the headline does not hold; the rest is one
    // small labelled block; the table says only what one block stands for.
    {
      const k = d30.kpis, rung = k.ibAnswered + k.ibMissedFree + k.ibMissedBusy, ext = k.obExt || {};
      const fmt = (n) => Number(n).toLocaleString('en-US');
      const wantMore = ['Calls to colleagues = ' + fmt(k.obTotal) + (k.obTotal ? ' · ' + fmt(k.obConnected) + ' connected' : '')];
      if (ext.total) wantMore.push('Calls to outside numbers = ' + fmt(ext.total) + ' · ' + fmt(ext.connected || 0) + ' connected');
      const more = card.more.filter((x) => !/^Outside answered/.test(x));
      record('P4: the card is one headline (count + rate when free), one bar, a key line, and one labelled block for the rest',
        card.head === fmt(k.ibAnswered) + ' of ' + fmt(rung) + ' answered' + Math.round(k.ibAnswered / (k.ibAnswered + k.ibMissedFree) * 100) + '% when free'
          && card.key === 'answered' + fmt(k.ibMissedFree) + ' missed' + fmt(k.ibMissedBusy) + ' busy'
          && JSON.stringify(more) === JSON.stringify(wantMore)
          && (!k.via || card.more.some((x) => /^Outside answered = \d[\d,]* their line · \d[\d,]* main line/.test(x))),
        JSON.stringify({ head: card.head, key: card.key, more: card.more }));
      record('P4 follow-on: every percent on the card is a whole percent, like Team Rings beside it',
        card.pcts.length === d30.agents.length && card.pcts.every((x) => /^(\d{1,3}%|–)$/.test(x)) && /answered\d{1,3}% when free$/.test(card.head),
        JSON.stringify({ pcts: card.pcts, head: card.head }));
      record('P4: the agent table keeps fixed columns inside the card (no sideways overflow) and names its block size once, in the header',
        card.layout === 'fixed' && !!card.wrapW && card.wrapW[0] <= card.wrapW[1] && (card.unit === '' || /^= \d+$/.test(card.unit)),
        JSON.stringify({ layout: card.layout, wrapW: card.wrapW, unit: card.unit }));
    }
    record('D3: the panel says when the data stops early and names the gap', /not imported/.test(card.note) && /1 workday/.test(card.note), card.note);

    // DV-1: the Direct view reads the SAME payload -- no second request.
    await pick('direct');
    const dv = await page.evaluate(() => {
      const shown = (id) => { const x = document.getElementById(id); return !!x && getComputedStyle(x).display !== 'none'; };
      const rows = Array.from(document.querySelectorAll('#agents-dc-tbody tr[data-agent]'));
      const num = (x) => parseFloat(x.style.flexGrow || (x.style.flex || '').split(' ')[0]);
      const first = rows[0];
      const bar = first && first.querySelector('td.lb-bar-td .ob-obar');
      return { dir: document.body.getAttribute('data-dir'), dc: shown('agents-dc-wrap'), inb: shown('agents-in-wrap'), ob: shown('agents-ob-wrap'),
               rings: shown('dept-team-rings'), tob: shown('dept-team-outbound'), tdc: shown('dept-team-direct'),
               rows: rows.length, agent: first ? first.getAttribute('data-agent') : '',
               heads: Array.from(document.querySelectorAll('#agents-dc-thead tr:not(.lb-groups) th')).map((t) => t.textContent.replace(/[▲▼▽]/g, '').trim()),
               barSum: bar ? Array.from(bar.querySelectorAll('.ob-obar-seg')).reduce((a, x) => a + num(x), 0) : -1,
               nums: first && first.querySelector('.lb-n') ? first.querySelector('.lb-n').textContent : '',
               total: (document.querySelector('#agents-dc-tfoot tr') || {}).textContent || '',
               info: (document.getElementById('dqe-table-info') || { getAttribute: () => '' }).getAttribute('title') || '',
               note: (document.getElementById('agents-dc-note') || {}).textContent || '',
               calls: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallReport').length };
    });
    const callsBefore = card.calls.length;
    const a0 = d30.agents.find((a) => a.agent === dv.agent) || {};
    record('DV-1: Direct shows the Direct table and the Team Direct Calls panel only, with no second request',
      dv.dir === 'direct' && dv.dc && !dv.inb && !dv.ob && !dv.rings && !dv.tob && dv.tdc && dv.calls === callsBefore,
      JSON.stringify(dv).slice(0, 200));
    record('DV-1: one row per agent the report carries, headed Agent / Answered / missed / Ans % / Connected / not / Conn % / Avg talk, then who called (admin)',
      dv.rows === d30.agents.length
        && JSON.stringify(dv.heads) === JSON.stringify(['Agent', 'Answered / missed', 'Ans %', 'Connected / not', 'Conn %', 'Avg talk', 'Own dept', 'Other depts', 'Outside']),
      JSON.stringify(dv.heads));
    // DWC-1 (owner 2026-12-29): the answer rate by who called -- one request
    // for this window, the count under every rate, the low cell marked.
    {
      const who = require('./payloads/direct-callers.json');
      const w = await page.evaluate(() => ({
        rows: Array.from(document.querySelectorAll('#agents-dc-tbody tr[data-agent]')).map((r) => ({
          agent: r.getAttribute('data-agent'),
          cells: Array.from(r.querySelectorAll('.dcw-cell')).map((c) => c.textContent),
          low: r.querySelectorAll('.dcw-cell.is-low').length,
          tip: (r.querySelectorAll('.dcw-cell')[1] || { title: '' }).title })),
        total: Array.from(document.querySelectorAll('#agents-dc-tfoot .dcw-cell')).map((c) => c.textContent),
        note: (document.getElementById('agents-dc-who') || {}).textContent || '',
        calls: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallerDepts').map((c) => c.args[0]),
        wide: (function () { const x = document.getElementById('agents-dc-wrap'); return [x.scrollWidth, x.clientWidth, document.documentElement.scrollWidth, window.innerWidth]; })() }));
      const cell = (c) => Math.round(c.rate) + '%' + c.answered + '/' + (c.answered + c.missed);
      record('DWC-1: each agent\'s rate by own / other departments / outside equals the server\'s, with its count; the lower ones are marked',
        w.rows.length === who.agents.length && w.rows.every((r) => { const a = who.agents.find((x) => x.agent === r.agent);
          return r.cells[0] === cell(a.own) && r.cells[1] === (a.lower ? '▼ ' : '') + cell(a.other) && r.cells[2] === cell(a.outside) && r.low === (a.lower ? 1 : 0); })
          && w.rows.some((r) => r.low) && w.rows.some((r) => !r.low),
        JSON.stringify(w.rows.slice(0, 2)));
      record('DWC-1: one request for the window the table shows; the total row and the line under the table say the pooled answer and the coverage',
        w.calls.length === 1 && w.calls[0].department === 'CSR' && w.calls[0].to === d30.meta.to
          && w.total[1] === cell(who.totals.other) && /by who called: own department \d+% \(\d+ of \d+\)/.test(w.note)
          && /1 of the \d+ agents with 5 or more/.test(w.note) && /no roster column/.test(w.note) && /Covers \d+ of the \d+ days/.test(w.note),
        JSON.stringify({ calls: w.calls, total: w.total, note: w.note }));
      record('DWC-1: the three extra columns do not push the page sideways', w.wide[2] <= w.wide[3], JSON.stringify(w.wide));
    }
    record('DV-1: the most-rung agent leads, and their bar adds up to every call that rang their line',
      dv.barSum === (a0.ibAnswered || 0) + (a0.ibMissedFree || 0) + (a0.ibMissedBusy || 0)
        && dv.nums.replace(/\s/g, '') === (a0.ibAnswered || 0) + '/' + (a0.ibMissedFree || 0)
        && d30.agents.every((a) => (a.ibAnswered + a.ibMissedFree + a.ibMissedBusy) <= dv.barSum),
      JSON.stringify({ agent: dv.agent, sum: dv.barSum, nums: dv.nums }));
    record('DV-1: the total row carries the report\'s totals', dv.total.indexOf(d30.kpis.ibAnswered + '/' + d30.kpis.ibMissedFree) !== -1, dv.total.slice(0, 120));
    record('DV-1: the ⓘ says what Direct counts and that busy is left out; the data gap stays a visible note',
      /own extension/.test(dv.info) && /busy/.test(dv.info) && /not imported/.test(dv.note), JSON.stringify({ info: dv.info.slice(0, 80), note: dv.note }));
    // DO-1 (owner 2026-11-05): outbound here is calls to colleagues; the
    // calls to outside numbers are one small line under it, never in the bar.
    const dvo = await page.evaluate(() => {
      const r = document.querySelector('#agents-dc-tbody tr[data-agent]');
      const out = r.querySelectorAll('td.lb-bar-td')[1];
      const num = (x) => parseFloat(x.style.flexGrow || (x.style.flex || '').split(' ')[0]);
      return { agent: r.getAttribute('data-agent'),
        barSum: Array.from(out.querySelectorAll('.ob-obar-seg')).reduce((a, x) => a + num(x), 0),
        ext: (out.querySelector('.dc-ext-line') || {}).textContent || '',
        group: (document.querySelector('#agents-dc-thead .lb-g--out') || {}).textContent || '',
        card: (document.querySelector('#dept-team-direct .tdc-split') || {}).textContent || '',
        info: (document.getElementById('dqe-table-info') || { getAttribute: () => '' }).getAttribute('title') || '' };
    });
    const ao = d30.agents.find((a) => a.agent === dvo.agent) || {};
    record('DO-1: the Direct view\'s outbound bar is calls to colleagues, the outside calls a small line under it; the card and the ⓘ say so',
      dvo.barSum === ao.obTotal && ao.obTotal === ao.obIntTotal && dvo.ext === '+' + ao.obExtTotal + ' to outside numbers'
        && /^Called colleagues/.test(dvo.group) && /Calls to colleagues/.test(dvo.card) && /to outside numbers/.test(dvo.card)
        && /Outbound here is calls to colleagues/.test(dvo.info),
      JSON.stringify({ dvo: dvo, ob: [ao.obTotal, ao.obIntTotal, ao.obExtTotal] }));
    await page.click('#agents-dc-thead th[data-dc-sort="agent"]'); await page.waitForTimeout(300);
    const names = await page.evaluate(() => Array.from(document.querySelectorAll('#agents-dc-tbody tr[data-agent]')).map((r) => r.getAttribute('data-agent')));
    const asc = names.slice().sort((x, y) => x.localeCompare(y));
    record('DV-1: the Direct headers sort', names.length > 1 && (names.join('|') === asc.join('|') || names.join('|') === asc.slice().reverse().join('|')), names.join(', '));
    await page.locator('#agents-dc-tbody tr[data-agent]').first().click();
    await page.waitForTimeout(900);
    const dp = await page.evaluate(() => { const p = document.getElementById('ap-panel'); return { open: !!p, inDc: !!p && !!p.closest('#agents-dc-tbody') }; });
    record('DV-1: a Direct row opens the inline agent panel beneath it', dp.open && dp.inDc, JSON.stringify(dp));
    // DDS-2 (owner 2026-12-29): every day box has a queue line (Q) and a line
    // for calls to the agent's own line (D), the same in every view; from a
    // Direct row the day opens on its Direct calls tab.
    {
      const box = () => page.evaluate(() => { const p = document.getElementById('ap-panel');
        const all = p ? Array.from(p.querySelectorAll('.ap-day')) : [];
        const lines = (b) => b ? Array.from(b.querySelectorAll('.ap-day-f')).map((x) => x.textContent) : [];
        return { last: lines(all[all.length - 1]), busy: lines(all[all.length - 3])[1], unread: lines(all[all.length - 4])[1],
          title: all.length ? all[all.length - 1].title : '', note: p ? p.querySelector('.ap-note').textContent : '',
          clipped: all.filter((b) => b.scrollWidth > b.clientWidth).length,
          strips: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getAgentDayStrip').length,
          tab: p && p.querySelector('.ap-tab.is-on') ? p.querySelector('.ap-tab.is-on').getAttribute('data-ap-tab') : '' }; });
      const b1 = await box();
      record('DDS-2: a day box reads queue calls (Q), direct calls (D), then outbound; from a Direct row the day opens on Direct calls',
        JSON.stringify(b1.last) === JSON.stringify(['Q: 10 ans \u00b7 2 miss', 'D: 1 ans \u00b7 0 miss', '3 outbound'])
          && /direct: 1 answered \(1 from colleagues, 0 from outside\)/.test(b1.title) && /Q = queue calls/.test(b1.note) && b1.tab === 'direct' && b1.clipped === 0,
        JSON.stringify(b1));
      record('DDS-2: a day that only rang while busy says so; a day the import missed is a dash, not a zero',
        b1.busy === 'D: 1 busy' && b1.unread === 'D: \u2013', JSON.stringify([b1.busy, b1.unread]));
      await pick('in'); await page.waitForTimeout(600);
      const b2 = await box();
      record('DDS-2: the same boxes stay under the agent in another view, with nothing asked again',
        JSON.stringify(b2.last) === JSON.stringify(b1.last) && b2.strips === b1.strips, JSON.stringify(b2.last));
      record('DVD-1: Direct is never saved as the opening view', await page.evaluate(() => localStorage.getItem('cdr.dept.direction')) === 'in');
      await pick('direct'); await page.waitForTimeout(600);
      record('DVD-1: ...nor after choosing it', await page.evaluate(() => localStorage.getItem('cdr.dept.direction')) === 'in');
    }
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);

    // A panel row opens the Direct view at that agent (from another view too).
    await pick('both');
    const target = d30.agents[d30.agents.length - 1].agent;
    await page.click('#tdc-tbody tr.trp-row[data-tdc-agent="' + target + '"]');
    await page.waitForTimeout(900);
    const jumped = await page.evaluate((n) => ({ dir: document.body.getAttribute('data-dir'),
      hit: !!document.querySelector('#agents-dc-tbody tr.trp-jump-hit[data-agent="' + n + '"]') }), target);
    record('TDC-1: a panel row switches to the Direct view and marks that agent\'s row', jumped.dir === 'direct' && jumped.hit, JSON.stringify(jumped));
    await pick('both');

    // Retry + skeleton, on a fresh page: every load fails until the driver
    // lets it through; then Retry is held in flight (skeleton) and lands.
    {
      const pf = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      pf.on('pageerror', (e) => errors.push('tdc-retry pageerror: ' + e.message));
      await skipTour(pf);
      await pf.addInitScript(() => {
        localStorage.setItem('cdr.dept.direction', 'both');
        const set = () => { if (window.__HARNESS__) window.__HARNESS__.failOnce.getDirectCallReport = 99; else setTimeout(set, 0); };
        set();
      });
      await pf.goto('file://' + path.join(__dirname, 'site', 'index-admin.html'));
      await pf.waitForTimeout(2500);
      await openDept(pf, meta);
      const shownIn = (p2) => p2.evaluate(() => {
        const shown = (id) => { const x = document.getElementById(id); return !!x && getComputedStyle(x).display !== 'none'; };
        return { skel: shown('tdc-loading'), err: shown('tdc-error'), table: shown('tdc-table-wrap'),
                 busy: (document.getElementById('dept-team-direct') || { getAttribute: () => '' }).getAttribute('aria-busy'),
                 msg: (document.getElementById('tdc-error-msg') || {}).textContent || '',
                 rows: document.querySelectorAll('#tdc-tbody tr.trp-row').length };
      });
      const failed = await shownIn(pf);
      record('TDC-1: a failed load shows the error and a Retry, not an empty table', failed.err && /injected failure/.test(failed.msg) && !failed.table && !failed.skel,
        JSON.stringify(failed));
      await pf.evaluate(() => { window.__HARNESS__.failOnce.getDirectCallReport = 0; window.__HARNESS__.delay = { getDirectCallReport: 1200 }; });
      await pf.click('#tdc-retry');
      await pf.waitForTimeout(250);
      const loading = await shownIn(pf);
      record('TDC-1: while it loads the panel shows a skeleton and says it is busy', loading.skel && loading.busy === 'true' && !loading.table && !loading.err,
        JSON.stringify(loading));
      await pf.waitForTimeout(1800);
      const after = await shownIn(pf);
      record('TDC-1: Retry loads the panel', !after.err && !after.skel && after.table && after.rows === d30.agents.length, JSON.stringify(after));
      await pf.close();
    }

    // P4: on a fresh page -- (1) the loader is there from the first moment,
    // while the page's OWN load is still out and no direct request exists;
    // (2) Team Rings and Team Direct Calls share the column without painting
    // over each other; (3) a new range keeps the last figures under a frost.
    {
      const pl = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      pl.on('pageerror', (e) => errors.push('tdc-p4 pageerror: ' + e.message));
      await skipTour(pl);
      await pl.addInitScript(() => {
        localStorage.setItem('cdr.dept.direction', 'in');
        const set = () => { if (window.__HARNESS__) window.__HARNESS__.delay = { getDepartmentSummary: 1500 }; else setTimeout(set, 0); };
        set();
      });
      await pl.goto('file://' + path.join(__dirname, 'site', 'index-admin.html'));
      await pl.waitForTimeout(400);
      await pl.click('#my-dept-btn');
      await pl.waitForTimeout(300);
      const state = () => pl.evaluate(() => {
        const shown = (id) => { const x = document.getElementById(id); return !!x && getComputedStyle(x).display !== 'none'; };
        const box = (id) => { const x = document.getElementById(id); if (!x || getComputedStyle(x).display === 'none') return null;
          const b = x.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height), sh: x.scrollHeight, ch: x.clientHeight }; };
        const body = document.getElementById('tdc-body');
        const frost = body ? body.querySelector(':scope > .ds-frost') : null;
        return { skel: shown('tdc-loading'), body: shown('tdc-body'), err: shown('tdc-error'),
          frost: !!frost && getComputedStyle(frost).display !== 'none',
          busy: (document.getElementById('dept-team-direct') || { getAttribute: () => '' }).getAttribute('aria-busy'),
          head: ((document.querySelector('#tdc-tiles .tdc-split-head') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
          date: (document.getElementById('tdc-date') || {}).textContent || '',
          direct: (window.__HARNESS__.calls || []).filter((c) => c.fn === 'getDirectCallReport').length,
          dir: document.body.getAttribute('data-dir'), rings: box('dept-team-rings'), tdc: box('dept-team-direct') };
      });
      const first = await state();
      record('P4: the card shows its loader from the first moment -- while the page itself is still loading, before any direct request',
        first.skel && !first.body && !first.err && first.busy === 'true' && first.direct === 0, JSON.stringify(first));
      await pl.waitForTimeout(2600);
      await pl.evaluate(() => { window.__HARNESS__.delay = {}; });
      const loaded = await state();
      record('P4: Inbound view -- Team Rings keeps its height and ends above Team Direct Calls (it used to collapse and paint over the card)',
        loaded.dir === 'in' && !!loaded.rings && !!loaded.tdc && loaded.rings.sh <= loaded.rings.ch + 1
          && loaded.rings.h > 120 && loaded.rings.bottom <= loaded.tdc.top && !loaded.skel && loaded.body && !loaded.frost && loaded.busy === 'false',
        JSON.stringify(loaded));
      // A new range, its reply held back: the old figures stay, frosted.
      await pl.evaluate(() => { window.__HARNESS__.delay = { getDirectCallReport: 1500 }; });
      await pl.fill('#from-date', meta.from30); await pl.fill('#to-date', meta.latest);
      await pl.click('#refresh-btn');
      await pl.waitForTimeout(900);
      const mid = await state();
      record('P4: while a new range loads, the last figures stay on the card under a frost -- no skeleton, and the card says it is busy',
        mid.body && mid.frost && !mid.skel && !mid.err && mid.busy === 'true' && mid.head === loaded.head && mid.head !== '', JSON.stringify(mid));
      await pl.waitForTimeout(2200);
      const done = await state();
      record('P4: ...and the new range\'s figures replace them, the frost gone',
        done.body && !done.frost && !done.skel && done.busy === 'false' && done.date.indexOf(meta.from30) === 0
          && done.direct === mid.direct, JSON.stringify(done));
      // ── P4 follow-ons, same page (Inbound view, Team Rings + Team Direct Calls) ──
      // Team Rings is busy WITH the page: a same-department Refresh frosts it
      // from the request, not only once the summary lands.
      const frosted = (id) => pl.evaluate((pid) => { const e = document.getElementById(pid); const f = e && e.querySelector(':scope > .ds-frost');
        return !!f && getComputedStyle(f).display !== 'none'; }, id);
      await pl.evaluate(() => { window.__HARNESS__.delay = { getDepartmentSummary: 1500 }; });
      await pl.click('#refresh-btn');
      await pl.waitForTimeout(500);
      const ringsMid = await frosted('dept-team-rings');
      const qcdMid = await frosted('dept-qcd-snapshot');
      await pl.waitForTimeout(2600);
      const ringsDone = await frosted('dept-team-rings');
      const qcdDone = await frosted('dept-qcd-snapshot');
      record('P4 follow-on: Team Rings frosts from the page request on a same-department Refresh, and clears when it lands',
        ringsMid && !ringsDone, JSON.stringify({ mid: ringsMid, done: ringsDone }));
      record('P6: Queue Call Data frosts with it, and clears when the page lands',
        qcdMid && !qcdDone, JSON.stringify({ mid: qcdMid, done: qcdDone }));
      // The Direct view of the table keeps its rows while a new range loads.
      await pl.evaluate(() => { window.__HARNESS__.delay = {}; });
      await pl.click('#dept-dir-switch [data-dir-pick="direct"]');
      await pl.waitForTimeout(500);
      const dcBefore = await pl.evaluate(() => document.querySelectorAll('#agents-dc-tbody tr[data-agent]').length);
      await pl.evaluate(() => { window.__HARNESS__.delay = { getDirectCallReport: 1500 }; });
      await pl.fill('#from-date', meta.latest); await pl.fill('#to-date', meta.latest);
      await pl.click('#refresh-btn');
      await pl.waitForTimeout(900);
      const dcMid = await pl.evaluate(() => ({ rows: document.querySelectorAll('#agents-dc-tbody tr[data-agent]').length,
        frost: (function () { const f = document.querySelector('#agents-dc-wrap > .ds-frost'); return !!f && getComputedStyle(f).display !== 'none'; })() }));
      await pl.waitForTimeout(2200);
      const dcDone = await pl.evaluate(() => ({ rows: document.querySelectorAll('#agents-dc-tbody tr[data-agent]').length,
        frost: (function () { const f = document.querySelector('#agents-dc-wrap > .ds-frost'); return !!f && getComputedStyle(f).display !== 'none'; })() }));
      record('P4 follow-on: the Direct view keeps its rows under the frost while a new range loads (it used to blank)',
        dcBefore > 0 && dcMid.rows === dcBefore && dcMid.frost && dcDone.rows > 0 && !dcDone.frost, JSON.stringify({ before: dcBefore, mid: dcMid, done: dcDone }));
      await pl.evaluate(() => { window.__HARNESS__.delay = {}; });
      // Each side panel folds to its header, and the choice survives a reload.
      const fold = () => pl.evaluate(() => {
        const p = document.getElementById('dept-team-direct'), b = p.querySelector('.side-collapse');
        const kids = Array.from(p.children).filter((c) => !c.classList.contains('dept-qcd-header'));
        return { folded: p.classList.contains('is-collapsed'), expanded: b.getAttribute('aria-expanded'), title: b.title,
          h: Math.round(p.getBoundingClientRect().height), hidden: kids.every((c) => getComputedStyle(c).display === 'none'),
          head: getComputedStyle(p.querySelector('.dept-qcd-header')).display !== 'none', label: b.getAttribute('aria-label'),
          buttons: document.querySelectorAll('.dept-side .side-collapse').length,
          stored: localStorage.getItem('cdr.dept.side.collapsed'),
          // Which keys the page holds -- so a failure here says whether ONE
          // key went missing or the whole store did.
          keys: Object.keys(localStorage).sort().join(',') };
      });
      const open0 = await fold();
      await pl.focus('#dept-team-direct .side-collapse');
      await pl.keyboard.press('Enter');
      await pl.waitForTimeout(250);
      const shut = await fold();
      record('P4 follow-on: a side panel folds to its header from the keyboard -- body hidden, the control says so, the choice stored',
        open0.buttons === 4 && !open0.folded && open0.expanded === 'true' && /show or hide this panel$/.test(open0.label)
          && shut.folded && shut.expanded === 'false' && shut.hidden && shut.head && shut.h < 90 && shut.h < open0.h
          && shut.stored === '["dept-team-direct"]' && shut.title === 'Show this panel', JSON.stringify({ open0: open0, shut: shut }));
      // The product owns two things here: the fold WRITES the choice (asserted
      // just above) and a stored choice is APPLIED on load (asserted below).
      // Carrying the value across the reload is the browser's job, and under
      // load headless Chromium drops a just-written key on reload -- measured:
      // 2 of 5 runs with five drivers side by side, every OTHER key intact, no
      // product code removing it, and a 1.2 s settle did not help. So the
      // stored choice is put back by an init script, the way this page's
      // other preferences are seeded, and the load is what is tested.
      await pl.addInitScript(() => { localStorage.setItem('cdr.dept.side.collapsed', '["dept-team-direct"]'); });
      await pl.reload();
      await pl.waitForTimeout(1500);
      await pl.click('#my-dept-btn');
      await pl.waitForTimeout(2500);
      const afterReload = await fold();
      await pl.click('#dept-team-direct .side-collapse');
      await pl.waitForTimeout(250);
      const reopened = await fold();
      record('P4 follow-on: the folded panel is still folded after a reload, and opens again with its figures',
        afterReload.folded && afterReload.hidden && !reopened.folded && !reopened.hidden && reopened.stored === '[]' && reopened.h > 200,
        JSON.stringify({ afterReload: afterReload, reopened: reopened }));
      await pl.close();
    }

    await page.click('#tdc-open-report');
    await page.waitForTimeout(1500);
    const modal = await page.evaluate(() => ({ open: getComputedStyle(document.getElementById('direct-call-modal')).display !== 'none',
      results: getComputedStyle(document.getElementById('direct-call-results')).display !== 'none',
      dept: (document.getElementById('direct-call-dept') || {}).value }));
    record('D3: "Open the Direct Calls report" opens the report on the same dept, run', modal.open && modal.results && modal.dept === 'CSR', JSON.stringify(modal));
    const adminLabel = await page.evaluate(() => (document.getElementById('tdc-open-report') || {}).textContent || '');
    record('MFC-4: an admin still gets the report modal, and the button says so', /^Open the Direct Calls report/.test(adminLabel), adminLabel);
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  }

  // SB-6 (owner 2026-10-28): the CSR Transfer detail as two split bars --
  // where the transfers went (the destinations, the rest of the tracked list,
  // and the untracked part hatched) adds up to the transfers; each agent's bar
  // is their calls handled, the transferred part tier-coloured; sorted by
  // transfers (owner).
  {
    await page.evaluate(() => { const s = document.getElementById('dept-transfer-section'); if (s) s.open = true; });
    await page.waitForTimeout(300);
    const tf = await page.evaluate(() => {
      const num = (x) => parseFloat(x.style.flexGrow || (x.style.flex || '').split(' ')[0]);
      const sub = (document.getElementById('dept-transfer-sub') || {}).textContent || '';
      const m = /^([\d,]+) transfers? of ([\d,]+) calls/.exec(sub);
      const dest = Array.from(document.querySelectorAll('#dept-transfer-queues .ob-obar-seg')).map((x) => x.getAttribute('data-seg') + ':' + num(x));
      const agents = Array.from(document.querySelectorAll('#dept-transfer-agents .dtf-track .ob-obar')).map((b) =>
        Array.from(b.querySelectorAll('.ob-obar-seg')).map((x) => x.getAttribute('data-seg') + ':' + num(x)));
      const nums = Array.from(document.querySelectorAll('#dept-transfer-agents .dtf-num strong')).map((x) => Number(x.textContent.replace(/,/g, '')));
      return { shown: getComputedStyle(document.getElementById('dept-transfer-section')).display !== 'none',
        transferred: m ? Number(m[1].replace(/,/g, '')) : -1, calls: m ? Number(m[2].replace(/,/g, '')) : -1,
        dest: dest, agents: agents, nums: nums,
        note: (document.getElementById('dept-transfer-note') || {}).textContent || '' };
    });
    const destSum = tf.dest.reduce((a, x) => a + Number(x.split(':')[1]), 0);
    const agentTr = tf.agents.reduce((a, segs) => a + segs.filter((x) => /^tf-|^unk/.test(x)).reduce((b, x) => b + Number(x.split(':')[1]), 0), 0);
    const agentCalls = tf.agents.reduce((a, segs) => a + segs.reduce((b, x) => b + Number(x.split(':')[1]), 0), 0);
    record('SB-6: where the transfers went is one bar that adds up to the transfers, the untracked part hatched and named',
      tf.shown && tf.transferred > 0 && destSum === tf.transferred && tf.dest.some((x) => /^hatch:/.test(x)) && /hatched part/.test(tf.note)
        && tf.dest.filter((x) => /^cat\d:/.test(x)).length === 5 && tf.dest.some((x) => /^unk:/.test(x)),
      JSON.stringify({ dest: tf.dest, transferred: tf.transferred, note: tf.note }));
    record('SB-6: each agent\'s bar is their calls handled with the transferred part coloured, adding up to the section totals; sorted by transfers',
      agentTr === tf.transferred && agentCalls === tf.calls && tf.agents.every((segs) => /^tf-(deep|light|amber|red):/.test(segs[0]))
        && tf.nums.every((n, i) => i === 0 || tf.nums[i - 1] >= n),
      JSON.stringify({ agents: tf.agents, nums: tf.nums, calls: tf.calls }));
  }

  // TD-1 / TD-2 (owner 2026-11-05): chips vs the prior window on the section
  // line, every named destination and every agent; the "other tracked queues"
  // key opens the list of those destinations, by click and by keyboard.
  {
    const td = await page.evaluate(() => {
      const q = (sel) => Array.from(document.querySelectorAll(sel));
      return {
        sub: q('#dept-transfer-sub .dts-delta').length,
        legs: q('#dept-transfer-queues .ob-legend .ob-leg').map((l) => l.getAttribute('data-seg') + ':' + l.querySelectorAll('.dts-delta').length),
        agents: q('#dept-transfer-agents .dtf-num').length,
        agentChips: q('#dept-transfer-agents .dtf-num .dts-delta').length,
        restHidden: (document.getElementById('dept-transfer-rest') || {}).hidden,
        restRows: q('#dept-transfer-rest .dtf-rest-name').length,
      };
    });
    record('TD-1: the section line, every named destination and every agent carry a chip vs the prior period',
      td.sub === 1 && td.legs.filter((x) => /^(cat\d|unk):1$/.test(x)).length === td.legs.filter((x) => !/^hatch/.test(x)).length
        && td.agents > 0 && td.agentChips === td.agents,
      JSON.stringify(td));
    await page.click('#dept-transfer-queues .ob-leg[data-seg="unk"]');
    await page.waitForTimeout(150);
    const open1 = await page.evaluate(() => {
      const r = document.getElementById('dept-transfer-rest');
      const k = document.querySelector('#dept-transfer-queues .ob-leg[data-seg="unk"]');
      return { shown: !!r && !r.hidden && r.getBoundingClientRect().height > 0, exp: k && k.getAttribute('aria-expanded'),
        rows: Array.from(document.querySelectorAll('#dept-transfer-rest .dtf-rest-name')).map((x) => x.textContent),
        chips: document.querySelectorAll('#dept-transfer-rest .dts-delta').length };
    });
    await page.focus('#dept-transfer-queues .ob-leg[data-seg="unk"]');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    const closed = await page.evaluate(() => document.getElementById('dept-transfer-rest').hidden);
    record('TD-2: clicking "other tracked queues" lists each of them with its count and chip; Enter closes it again',
      td.restHidden === true && open1.shown && open1.exp === 'true' && open1.rows.length === td.restRows && td.restRows >= 1
        && open1.chips === open1.rows.length && closed === true,
      JSON.stringify({ td: td, open1: open1, closed: closed }));
  }

  const realErrors = errors.filter((e) => !/favicon|Failed to load resource|ERR_FILE_NOT_FOUND/i.test(e));
  record('no page/console errors during the walk', realErrors.length === 0,
    Array.from(new Set(realErrors)).slice(0, 3).join(' | '));

  await page.close();
  await browser.close();
  const failed = results.filter((r) => !r.pass);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  if (failed.length) {
    console.log('\nFAILED:');
    failed.forEach((f) => console.log('  - ' + f.name + (f.detail ? ': ' + f.detail : '')));
  }
  process.exit(failed.length ? 1 : 0);
})();
