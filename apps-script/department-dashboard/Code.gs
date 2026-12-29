/**
 * Department Dashboard - web app entry point.
 *
 * Build is incremental:
 *   Step A: doGet renders resolved identity (admin check only).
 *   Step B: real Auth + Access Control sheet + access-denied page.
 *   Step C (this file): dashboard.html template with date picker,
 *     admin dept dropdown, sortable agent table; data wired to
 *     getDepartmentSummary (mocked in Data.gs for Step C).
 *   Step D: real data layer (read, filter, aggregate, cache).
 *   Step E: roster vs queue scope toggle + diagnostics panel.
 */

function doGet(e) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);

  // R18d (owner): first-sighting / outcome-change notification. Best-effort
  // and BEFORE the branch so denied attempts notify too -- "who tried and
  // failed" is half the point on a rollout day. Never allowed to break a
  // page render.
  try { notifyLoginEvent_(email, user); } catch (err) {
    Logger.log('notifyLoginEvent_ failed (best-effort): %s', err);
  }

  // Phase B (agent role): agents get their OWN app -- a separate, small
  // template (agent.html), NOT the manager dashboard with surfaces hidden.
  // The allowlist discipline stays: any OTHER unrecognized role still lands
  // on access-denied.
  if (user.role === 'agent') {
    return renderAgentApp_(user);
  }
  // Phase C: view-as-agent -- an ADMIN opening ?agentPreview=<dept>||<name>
  // (the Access modal's Preview link) gets the agent app rendered for that
  // identity. SAFE: admins are entitled to all data; getAgentHome/History
  // authorize the REAL admin and take the dept/name from the request (their
  // existing admin-preview path). Non-admins never reach this branch.
  if (user.role === 'admin' && e && e.parameter && e.parameter.agentPreview) {
    var apTok = String(e.parameter.agentPreview).split('||');
    var apDept = String(apTok[0] || '').trim();
    var apName = String(apTok[1] || '').trim();
    if (apDept && apName && getAllDepartments_().indexOf(apDept) !== -1) {
      return renderAgentApp_({
        email: user.email, role: 'admin',
        agentDept: apDept, agentName: apName,
      }, /* preview= */ true);
    }
    // Malformed/unknown preview target: fall through to the normal dashboard.
  }
  if (user.role !== 'admin' && user.role !== 'manager') {
    return renderAccessDenied_(user);
  }
  return renderDashboard_(user);
}

/**
 * Agent role Phase B: the "My Performance" app (agent.html + script-agent).
 * A deliberately SEPARATE template from dashboard.html -- the manager client
 * is ~20K lines of role assumptions, and guarding every init path for a
 * third role is riskier than a second small page that shares styles.html
 * and the design tokens. Same userJson escape discipline as
 * renderDashboard_ (the `<` -> < pattern; see that function's comment).
 */
function renderAgentApp_(user, preview) {
  const tmpl = HtmlService.createTemplateFromFile('agent');
  const userObj = {
    email: user.email,
    role: user.role,
    agentDept: user.agentDept || '',
    agentName: user.agentName || '',
    preview: !!preview,   // Phase C: admin view-as-agent (banner + explicit req params)
  };
  tmpl.userJson = JSON.stringify(userObj).replace(/</g, '\\u003c');
  // CL-8 (broad-scan 2026-10-12): the agent page states the work window from
  // these constants, not a hardcoded "8:30 AM" -- incl. R49's earlier floor
  // for the CSR queue family (DASHBOARD_EARLY_WINDOW, pinned to the pipeline).
  tmpl.workWindowJson = JSON.stringify(agentWorkWindow_()).replace(/</g, '\\u003c');
  // R23: the RESOLVED answer standard for this agent's dept ({target, band}
  // -- CSR seed 92/2, company default 80/10), so the app's tint + chart line
  // agree with the manager dashboard's per-dept judgment.
  let agentStd = { target: ANSWER_TARGET_DEFAULT, band: ANSWER_AMBER_BAND_DEFAULT };
  try { agentStd = getAnswerStandardFor_(user.agentDept || null); } catch (e) { /* seed */ }
  tmpl.answerStdJson = JSON.stringify(agentStd).replace(/</g, '\\u003c');
  // Update notice: same load-time build stamp as renderDashboard_ -- the
  // agent app's heartbeat compares it against recordPresence's return.
  tmpl.buildStampJson = JSON.stringify(
    (typeof BUILD_STAMP_ === 'string' && BUILD_STAMP_) ? BUILD_STAMP_ : ''
  ).replace(/</g, '\\u003c');
  return tmpl.evaluate()
    .setTitle('My Performance — Call Data')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

/**
 * HtmlService template include helper. Used in templates as:
 *   <?!= include_('styles') ?>
 * Lets us split CSS / JS / HTML into separate files without a build.
 *
 * #4 (Round-16): EVALUATES the included file as a template (was
 * createHtmlOutputFromFile) so includes can NEST -- script.html is now an
 * assembler that includes the script-N-*.html fragments, which this change
 * resolves at render time. Behavior-identical for scriptlet-free files
 * (styles.html, the fragments): evaluating a template with no scriptlets
 * returns its content verbatim. The flip side: a stray scriptlet-open
 * sequence ANYWHERE in an included file now executes at render --
 * tests/unit/html-include-structure.test.js pins the fragments clean.
 */
function include_(filename) {
  return HtmlService.createTemplateFromFile(filename).evaluate().getContent();
}

/**
 * Fragment include for the assembled client (#4 hotfix). Apps Script's
 * HTML loader PARSES every file it loads -- raw JS outside any tag fails
 * with "Malformed HTML content" (which took the deployed app down; the
 * local harness cannot run Google's real template compiler, so only a
 * live render sees it). Each script-N-*.html fragment therefore wraps its
 * raw JS in its own <script> tags -- the shape the monolithic script.html
 * proved safe for years -- and this helper STRIPS that wrapper so the
 * assembler can splice the bodies into ONE script element / one IIFE.
 */
function includeJs_(filename) {
  var s = HtmlService.createHtmlOutputFromFile(filename).getContent();
  var open = s.indexOf('<' + 'script>');
  var close = s.lastIndexOf('</' + 'script>');
  if (open === -1 || close === -1 || close <= open) {
    throw new Error('includeJs_(' + filename + '): fragment must be wrapped in script tags.');
  }
  return s.slice(open + 8, close);
}

function renderDashboard_(user) {
  const tmpl = HtmlService.createTemplateFromFile('dashboard');
  // Trim user envelope before injection: don't leak admin email list,
  // and don't ship the full departments array to managers (they only
  // need their one).
  const userObj = {
    email: user.email,
    role: user.role,
    department: user.department,
    allDepts: !!user.allDepts,
    // #1: all-departments managers get the full dept list (for the header
    // selector) + the allDepts flag. Tier C: a MULTI-dept manager (>1 assigned
    // dept) also gets their dept list so the header selector can offer their
    // subset. Single-dept managers still get neither (they use `department`).
    departments: (user.role === 'admin' || user.allDepts
                  || (user.departments && user.departments.length > 1))
      ? user.departments : [],
    // Step 5a: the manager layer's release switch (Notifications.gs). False
    // for everyone until an admin turns NOTIFY_MANAGER_EDIT on; admins edit
    // the layer from the Notifications modal instead.
    notifyEdit: user.role === 'manager' && typeof notifyManagerEditEnabled_ === 'function'
      && notifyManagerEditEnabled_(),
    // BRF-1 (#100): the Insights brief's release to managers. Sent to admins
    // too, so View-as previews what a manager will see.
    briefManagers: (user.role === 'admin' || user.role === 'manager')
      && typeof insightsBriefManagersEnabled_ === 'function' && insightsBriefManagersEnabled_(),
  };
  // Pre-escape the JSON server-side and pass as a single template
  // string. Two reasons we do this here instead of inline in the
  // template scriptlet:
  //   1. Keeps any "<" character out of the .html file entirely, so
  //      there is zero possibility of an HTML parser closing the
  //      host <script> block early (an earlier inline version had
  //      that bug -- a comment literally contained the script-end
  //      pattern).
  //   2. The escape is the recommended JSON-in-script-tag pattern:
  //      replace "<" with its JSON unicode-escape form so the
  //      browser's JS parser turns it back into "<" at runtime.
  tmpl.userJson = JSON.stringify(userObj).replace(/</g, '\\u003c');
  // Pass the deployed web-app URL through to the client so the
  // "Open in new tab" buttons on each report modal can build a
  // shareable target URL. Reads the same DASHBOARD_URL Script
  // Property the alert emails already consume; if unset, the client
  // hides the Open-in-new-tab affordance gracefully.
  const dashboardUrl = PropertiesService.getScriptProperties()
    .getProperty('DASHBOARD_URL') || '';
  tmpl.dashboardUrlJson = JSON.stringify(dashboardUrl).replace(/</g, '\\u003c');
  // Work-window pill content (E2, Phase E). Server-side so a future
  // pipeline-side window change can be picked up by editing the
  // shared dashboard Config.gs constant rather than hand-syncing a
  // hardcoded HTML string. G5: plus the CSR family's earlier start (R49) for
  // the departments this viewer can open.
  tmpl.workWindowJson = JSON.stringify(workWindowPayload_(user)).replace(/</g, '\\u003c');
  // S5: company-holiday ranges (since H1 the `Company Holidays` SHEET, with
  // the COMPANY_HOLIDAYS Script Property only as its fallback -- parsed
  // server-side by getCompanyHolidayRanges_) so the client form hints' working-day math
  // (workingDaysBetween_) agrees with the server's countWorkingDays_ --
  // otherwise a holiday-straddling window would show a balanced hint and
  // then a length-mismatch banner on the results. [] when unset.
  let holidayRanges = [];
  try { holidayRanges = getCompanyHolidayRanges_(); } catch (e) { holidayRanges = []; }
  tmpl.companyHolidaysJson = JSON.stringify(holidayRanges).replace(/</g, '\\u003c');
  // #81: the ALL-department exception days, which the server's working-day
  // math (countWorkingDays_, computePriorWindow_) skips like holidays -- the
  // client mirrors (isCompanyHolidayIso_) read them so hint and results agree.
  let exceptionDates = [];
  try {
    exceptionDates = getExceptionDays_().filter(function (d) { return !d.depts.length; })
      .map(function (d) { return d.date; });
  } catch (e) { exceptionDates = []; }
  tmpl.exceptionDaysJson = JSON.stringify(exceptionDates).replace(/</g, '\\u003c');
  // MFC-11 (FO-261-4): the ONE-department exception days, { dept: [iso] }, for
  // the departments this viewer can open -- computePriorWindow_(from, to,
  // dept) skips them for that department (F11), and the Individual Report's
  // "Comparing against ..." preview has to skip the same days or it names a
  // window a day off the one the report then uses. Never another
  // department's days; {} on any failure (the preview then reads as before).
  tmpl.exceptionDaysDeptJson = JSON.stringify(exceptionDaysByDeptFor_(user)).replace(/</g, '\\u003c');
  // R7 (G-3): admin UI-surface toggles (UI_FLAGS Script Property, sanitized
  // against the Config.gs registry). [] when unset; best-effort.
  let uiFlags = [];
  try { uiFlags = getUiFlags_(); } catch (e) { uiFlags = []; }
  tmpl.uiFlagsJson = JSON.stringify(uiFlags).replace(/</g, '\\u003c');
  // RP-1 (#99): the admin's report pauses ({ keys, note }); the client decides
  // per VIEW (reportPaused_: not for an admin, yes inside View-as). The server
  // enforces it independently on every request. Nothing paused on a failure.
  let reportPauses = { keys: [], note: '' };
  try { reportPauses = getReportPauses_(); } catch (e) { /* nothing paused */ }
  tmpl.reportPausesJson = JSON.stringify(reportPauses).replace(/</g, '\\u003c');
  // Admin-tunable answer-rate standards (ANSWER_TARGETS Script Property,
  // Config.gs registry) so the client's benchmark tints / headline tones /
  // chart baseline agree with the server-side digest verdict. Seed default
  // on any failure; changes apply on each viewer's next page load.
  let answerTargets = { global: ANSWER_TARGET_DEFAULT };
  try { answerTargets = getAnswerTargets_(); } catch (e) { /* seed default */ }
  tmpl.answerTargetsJson = JSON.stringify(answerTargets).replace(/</g, '\\u003c');
  // R23: the full display-standards bundle (per-dept answer targets + amber
  // bands, CSR transfer tiers, the abandon standard) -- the three-tier tints
  // and the Help standards reference read window.__STANDARDS__.
  let standards = null;
  try { standards = getStandardsBundle_(); } catch (e) { standards = null; }
  tmpl.standardsJson = JSON.stringify(standards).replace(/</g, '\\u003c');
  // Update notice: bake the serving deployment's build stamp into the page so
  // the presence heartbeat's returned stamp (recordPresence) can detect a
  // redeploy while this page is open. '' when BuildStamp.gs is absent -- the
  // client suppresses the notice on an empty side.
  tmpl.buildStampJson = JSON.stringify(
    (typeof BUILD_STAMP_ === 'string' && BUILD_STAMP_) ? BUILD_STAMP_ : ''
  ).replace(/</g, '\\u003c');
  return tmpl.evaluate()
    .setTitle('Department Dashboard')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function renderAccessDenied_(user) {
  const tmpl = HtmlService.createTemplateFromFile('access_denied');
  tmpl.visitorEmail = user.email || '';
  tmpl.adminContact = getAdminEmails_()[0] || '';
  return tmpl.evaluate()
    .setTitle('Access Required')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}
