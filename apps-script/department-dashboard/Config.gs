/**
 * Department Dashboard - configuration constants.
 *
 * SPREADSHEET_ID is read from Script Properties so the same code can
 * point at dev/prod copies without edits. Set it once via:
 *   Project Settings > Script Properties > Add property
 *     name:  SPREADSHEET_ID
 *     value: <id from the CDR Report sheet URL>
 */

// Admin emails. Read from the ADMIN_EMAILS Script Property at request
// time (so add-an-admin is a one-click editor change, no redeploy),
// and fall back to ADMIN_EMAILS_FALLBACK if the property is unset --
// guarantees the original deployer keeps access even on a fresh
// project where Script Properties haven't been populated yet.
//
// Script Property format: comma-separated emails, e.g.
//   "robin.choudhury@universalmedsupply.com,other@universalmedsupply.com"
// Whitespace around commas is trimmed; case is folded by callers
// (isAdmin_ in Auth.gs).
const ADMIN_EMAILS_FALLBACK = Object.freeze([
  'robin.choudhury@universalmedsupply.com',
]);

// Public read accessor used by Auth.gs / Alerts.gs / CompanyOverview.gs.
// Returns a fresh array each call so callers can mutate safely.
function getAdminEmails_() {
  const raw = PropertiesService.getScriptProperties().getProperty('ADMIN_EMAILS');
  if (!raw) return ADMIN_EMAILS_FALLBACK.slice();
  const out = raw.split(',')
    .map(function (s) { return String(s || '').trim(); })
    .filter(function (s) { return !!s; });
  return out.length ? out : ADMIN_EMAILS_FALLBACK.slice();
}

/**
 * SEC-2 (broad-scan 2026-09-23, Batch 8): a per-USER cap on the report
 * emails a signed-in user can trigger (dept summary, IR, Insights, the
 * all-dept Queue report, Inbound, Outbound). Each send also BCCs an admin,
 * and the MailApp quota is SHARED with alerts, digests and the watchdogs, so
 * a devtools loop on one endpoint could starve every engine for the day.
 * Rolling window in CacheService (6 h, its maximum TTL): at most
 * USER_REPORT_EMAIL_CAP_ sends per user per window. Admins are capped too:
 * the quota does not care who drains it. Throws a user-facing error at the
 * cap; records the attempt BEFORE the send so a loop of failing sends is
 * bounded as well.
 *
 * F32 (broad-scan 2026-11-10): the read, the check and the write happen under
 * the script lock. Without it the three were separate cache calls, so parallel
 * requests each read the same count, each passed, and the cap admitted as many
 * as arrived together. The lock is held for those cache calls only -- never
 * across the send. It is a quota guard, not an audit, so it still fails OPEN:
 * if the lock cannot be had within a few seconds (an engine is mid-run) or
 * the cache is unavailable, the send goes ahead unchecked.
 */
var USER_REPORT_EMAIL_CAP_ = 30;
var USER_REPORT_EMAIL_WINDOW_S_ = 6 * 3600;
var QUOTA_GUARD_LOCK_MS_ = 4000;
/**
 * Run `fn` under the script lock, for a short check-and-record on
 * CacheService (F32). Returns fn's result. If this execution already holds the
 * lock it is left alone (releasing here would release the caller's); if the
 * lock cannot be had in QUOTA_GUARD_LOCK_MS_, fn runs WITHOUT it -- the guards
 * that use this protect a quota, and must never block the thing they guard.
 */
function withQuotaGuardLock_(fn) {
  var lock = null, mine = false;
  try {
    lock = LockService.getScriptLock();
    if (!(typeof lock.hasLock === 'function' && lock.hasLock())) mine = !!lock.tryLock(QUOTA_GUARD_LOCK_MS_);
  } catch (le) { mine = false; }
  try { return fn(); }
  finally { if (mine) { try { lock.releaseLock(); } catch (re) { /* released */ } } }
}
function assertReportEmailThrottle_(email) {
  var who = String(email || '').trim().toLowerCase();
  if (!who) return;
  withQuotaGuardLock_(function () {
    var cache, key = 'mailThrottle:v1:' + who.slice(0, 200), now = Date.now(), stamps = [];
    try {
      cache = CacheService.getScriptCache();
      var raw = cache.get(key);
      stamps = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(stamps)) stamps = [];
    } catch (e) { return; }   // cache unavailable: fail OPEN (the send itself is authorized)
    var cutoff = now - USER_REPORT_EMAIL_WINDOW_S_ * 1000;
    stamps = stamps.filter(function (t) { return Number(t) > cutoff; });
    if (stamps.length >= USER_REPORT_EMAIL_CAP_) {
      throw new Error('You have sent ' + stamps.length + ' report emails in the last '
        + Math.round(USER_REPORT_EMAIL_WINDOW_S_ / 3600) + ' hours -- the limit protects the '
        + 'shared daily email quota that alerts and digests also use. Try again later.');
    }
    stamps.push(now);
    try { cache.put(key, JSON.stringify(stamps), USER_REPORT_EMAIL_WINDOW_S_); } catch (e2) { /* best-effort */ }
  });
}

/**
 * R28: the ONE send chokepoint for every dashboard email. Every
 * MailApp.sendEmail callsite routes through here (cross-file-pins.test.js
 * fails on a bare one) so the admin copy cannot be missed by a new sender.
 *
 * Copy rule (owner rulings 2026-09 / EML-2 2026-09-30): the first admin
 * (`getAdminEmails_()[0]`) gets a copy of EVERY email the app sends, so a
 * broken template, a wrong recipient, or a send that silently never happens
 * is seen the day it happens rather than when a manager mentions it. The copy
 * is a SEPARATE "[Copy]" message To the admin (see sendAppEmail_ for why not a
 * BCC). `EMAIL_BCC` (name kept for compatibility) overrides the address list
 * (comma-separated); `EMAIL_BCC=none` turns it off. An address already in
 * to/cc/bcc gets no copy (an admin-only alert does not arrive twice). Accepts the object form AND the (to, subject, body)
 * positional form MailApp supports. Lives beside getAdminEmails_ (not
 * Util.gs) because Config.gs is the one file every suite and file loads.
 */
function sendAppEmail_(a, b, c) {
  var msg;
  if (a && typeof a === 'object') {
    msg = {};
    for (var k in a) if (Object.prototype.hasOwnProperty.call(a, k)) msg[k] = a[k];
  } else {
    msg = { to: a, subject: b, body: c };
  }
  // R29: a `notice` spec becomes the HTML alternative via EmailKit's
  // ekNoticeHtml_ when the kit is loaded (always, in production's shared
  // scope; the unit suites load files selectively, and a suite without
  // EmailKit.gs still sends the plain body). The spec never reaches MailApp.
  if (msg.notice && typeof msg.notice === 'object') {
    if (!msg.htmlBody && typeof ekNoticeHtml_ === 'function') {
      try { msg.htmlBody = ekNoticeHtml_(msg.notice); }
      catch (e) { Logger.log('sendAppEmail_: notice render failed, sending plain body: ' + ((e && e.message) || e)); }
    }
    delete msg.notice;
  }
  // EML-2: the admin copy is a SEPARATE message addressed To the admin, sent
  // AFTER the real one -- never a BCC. The app sends as the deploying admin
  // ("Execute as: Me"), and a BCC to the sender's own mailbox lands in Sent
  // only (owner, 2026-09-30: no BCC shown, nothing in the inbox), while a
  // message To/CC the sender reaches the inbox (the Daily Queue Report and
  // failure notices do). A failed copy never fails the real send.
  var copyTo = appEmailCopyList_(msg);
  MailApp.sendEmail(msg);
  copyTo.forEach(function (addr) {
    try { MailApp.sendEmail(appEmailCopyMessage_(msg, addr)); }
    catch (e) { Logger.log('sendAppEmail_: admin copy to ' + addr + ' failed (the email itself was sent): ' + ((e && e.message) || e)); }
  });
  return msg;
}

/** EML-2 (PURE): the admin's copy of `msg` -- To the admin only, subject
 *  prefixed [Copy], and a first line naming who the original went to. */
function appEmailCopyMessage_(msg, addr) {
  var who = 'Sent to: ' + (msg.to || '(none)')
    + (msg.cc ? ' · cc: ' + msg.cc : '') + (msg.bcc ? ' · bcc: ' + msg.bcc : '');
  var copy = {};
  ['name', 'replyTo', 'noReply', 'attachments', 'inlineImages'].forEach(function (k) {
    if (msg[k] !== undefined) copy[k] = msg[k];
  });
  copy.to = addr;
  copy.subject = '[Copy] ' + (msg.subject || '');
  copy.body = 'Copy of an email the dashboard sent. ' + who + '\n\n' + (msg.body || '');
  if (msg.htmlBody) {
    var banner = '<div style="padding:8px 12px;margin:0 0 8px;background:#f2f2f2;border:1px solid #ddd;'
      + 'font:12px Arial,sans-serif;color:#333;">Copy of an email the dashboard sent. ' + appEsc_(who) + '</div>';
    var html = String(msg.htmlBody);
    var m = /<body[^>]*>/i.exec(html);
    copy.htmlBody = m ? html.slice(0, m.index + m[0].length) + banner + html.slice(m.index + m[0].length)
                      : banner + html;
  }
  return copy;
}

/** R29: DASHBOARD_URL + route hash, or '' when unset (senders then omit the CTA). */
function appDashUrl_(hash) {
  var url = '';
  try { url = String(PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '').trim(); } catch (e) {}
  return url ? (url + (hash || '')) : '';
}

/** R29: minimal HTML escaper for notice specs (Util.gs is not loaded by every suite). */
function appEsc_(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// ENG-6 (broad-scan 2026-09-23): EMAIL_BCC is hand-typed, and MailApp rejects
// the WHOLE message on one malformed bcc address -- so a single typo in the
// property failed every alert, digest, queue report and admin notice at once.
// Entries are now validated: a malformed one is dropped (and named on the
// Health page's `email-bcc` row); if NONE survive, the default first-admin BCC
// applies rather than silently BCC'ing nobody.
var APP_EMAIL_ADDR_RE_ = /^[^@\s,;<>()"]+@[^@\s,;<>()"]+\.[^@\s,;<>()"]+$/;

/** PURE-ish (reads EMAIL_BCC). { mode: 'default'|'none'|'list', valid[], invalid[] }. */
function appEmailBccConfig_() {
  var raw = '';
  try { raw = String(PropertiesService.getScriptProperties().getProperty('EMAIL_BCC') || '').trim(); } catch (e) {}
  if (!raw) return { mode: 'default', valid: [], invalid: [] };
  if (/^(none|off|false)$/i.test(raw)) return { mode: 'none', valid: [], invalid: [] };
  var valid = [], invalid = [];
  raw.split(/[,;\s]+/).map(function (x) { return x.trim(); }).filter(Boolean).forEach(function (x) {
    (APP_EMAIL_ADDR_RE_.test(x) ? valid : invalid).push(x);
  });
  return { mode: valid.length ? 'list' : 'default', valid: valid, invalid: invalid };
}

/** PURE-ish (reads EMAIL_BCC + ADMIN_EMAILS). The addresses that get a
 *  separate admin copy (EML-2) -- [] when none, or when every one of them
 *  already received the email (To/CC/BCC). */
function appEmailCopyList_(msg) {
  var cfg = appEmailBccConfig_();
  if (cfg.mode === 'none') return [];
  if (cfg.invalid.length) {
    Logger.log('sendAppEmail_: EMAIL_BCC has malformed address(es) -- dropped: ' + cfg.invalid.join(', ')
      + (cfg.valid.length ? '' : ' (none valid; using the default first-admin BCC)'));
  }
  var list = cfg.mode === 'list' ? cfg.valid : getAdminEmails_().slice(0, 1);
  var already = {};
  ['to', 'cc', 'bcc'].forEach(function (f) {
    String((msg && msg[f]) || '').split(/[,;\s]+/).forEach(function (x) {
      x = x.trim().toLowerCase(); if (x) already[x] = true;
    });
  });
  var out = [];
  list.forEach(function (x) {
    var key = x.toLowerCase();
    if (!already[key]) { already[key] = true; out.push(x); }
  });
  return out;
}

// ── DD-2 (broad-scan 2026-09-17): ONE answer-rate formula ──────────────────
//
// Two formulas were live. The My Department table, the agent app and
// team-tools (H2) compute Answer % as answered / (answered + missed); IR,
// Insights, the Overview tiles/trends/WoW, the low-answer-rate Alerts and
// the Digest computed answered / rung. The build flags a window leg Missed
// or Answered INDEPENDENTLY, so rung can exceed answered + missed and the
// two rates differ -- an alert could fire on a rate the manager's table did
// not show. Every server surface now routes through answerRatePct_, whose
// denominator is chosen by ONE switch:
//
//   ANSWER_RATE_FORMULA  (Script Property, Operator State #69)
//     'rung'        -- answered / rung            (default: today's behaviour)
//     'answerable'  -- answered / (answered+missed) (the H2 standard)
//
// The default is 'rung' so this deploy changes NO number; run
// probeAnswerRateFormulas() (Diagnostics.gs) to see both rates per dept over
// a window, then flip the property. The table and the agent app already ARE
// the H2 standard and are not switched. Memoized per execution (a suite that
// sets the property must reset ANSWER_RATE_FORMULA_MEMO_). Every cache that
// embeds a rate carries answerRateCacheTag_() so a flip cannot serve the
// other formula's payload for the TTL (the CORE-3 pattern).
var ANSWER_RATE_FORMULA_MEMO_ = null;
function getAnswerRateFormula_() {
  if (ANSWER_RATE_FORMULA_MEMO_) return ANSWER_RATE_FORMULA_MEMO_;
  var v = 'rung';
  try {
    var raw = String(PropertiesService.getScriptProperties().getProperty('ANSWER_RATE_FORMULA') || '').toLowerCase().trim();
    if (raw === 'answerable') v = 'answerable';
  } catch (e) { v = 'rung'; }
  ANSWER_RATE_FORMULA_MEMO_ = v;
  return v;
}
/** The denominator the active formula uses (0 when there is nothing to rate). */
function answerRateDenom_(answered, missed, rung) {
  var a = Number(answered) || 0, m = Number(missed) || 0, r = Number(rung) || 0;
  return getAnswerRateFormula_() === 'answerable' ? (a + m) : r;
}
/** Answer % (0-100, unrounded) under the active formula; 0 when the denominator is 0. */
function answerRatePct_(answered, missed, rung) {
  var d = answerRateDenom_(answered, missed, rung);
  return d > 0 ? ((Number(answered) || 0) / d) * 100 : 0;
}
/** Cache-key suffix for every payload that embeds a rate. */
function answerRateCacheTag_() { return 'rf-' + getAnswerRateFormula_(); }

// Sheet names. Roster sheet is the existing "DO NOT EDIT!" tab; the
// Access Control sheet is auto-created by setup_() on first run if
// missing. Queue extensions are parsed inline from the roster cells
// (e.g. "Robin Choudhury, 139"), so no separate Department Queues
// sheet is needed.
const SHEETS = Object.freeze({
  HISTORICAL: 'DQE Historical Data',
  ROSTER: 'DO NOT EDIT!',
  ACCESS_CONTROL: 'Access Control',
  ALERT_CONFIG: 'Alert Config',
  ALERT_LOG: 'Alert Log',
  PIPELINE_HEALTH: 'Pipeline Health',
  DIGEST_CONFIG: 'Digest Config',
  AGENT_ALIAS_OVERRIDES: 'Agent Alias Overrides',
  ORPHAN_FIX_LOG: 'Orphan Fix Log',
  DEPT_CONFIG: 'Dept Config',
  REPORT_USAGE: 'Report Usage',
  QUEUE_REPORT_SUBSCRIBERS: 'Queue Report Subscribers',
  COMPANY_HOLIDAYS: 'Company Holidays',
  DASHBOARD_STANDARDS: 'Dashboard Standards',
  EXCEPTION_DAYS: 'Exception Days',
  PARTIAL_DAYS: 'Partial Days',
  CALLBACK_NUMBER_LOG: 'Callback Number Log',
});

// Phase A (agent role, docs/agent-role-plan.md): Role + Agent Name are
// APPENDED so pre-existing 3-column rows keep meaning what they meant --
// a blank Role reads as 'manager'. Agent rows require Agent Name (exact
// roster match, INV-04 semantics).
const ACCESS_CONTROL_HEADERS = Object.freeze(['Email', 'Department', 'Notes', 'Role', 'Agent Name']);
const ALERT_CONFIG_HEADERS   = Object.freeze(['Department', 'Threshold %', 'Extra Recipients', 'Active', 'Notes', 'Skip Dates']);
const ALERT_LOG_HEADERS      = Object.freeze([
  'Timestamp', 'Department', 'Date Checked', 'Threshold %', 'Answer Rate %',
  'Sent', 'Recipients', 'Triggered By', 'Notes', 'Status',
]);
// Pipeline Health: append-only telemetry of daily-pipeline steps.
// Step is free-form; current writers emit 'autoImport', 'buildDQE',
// 'processIntegratedHistory:CDR' / ':QPath' / ':QCD' / ':CSR' / ':DQE'
// / ':Inbound', 'bulkBackfill:DQE', and 'inboundBackfill' (see
// INV-44). New steps don't require a schema bump. Status is 'success' or
// 'failure'. Rows is the count of rows the step touched (e.g. CSV
// rows imported, DQE rows written); empty when not meaningful.
// Duration is in milliseconds; Notes is free-form (typically an
// error message on failure or a brief summary on success).
const PIPELINE_HEALTH_HEADERS = Object.freeze([
  'Timestamp', 'Step', 'Status', 'Rows', 'Duration (ms)', 'Notes',
]);
// Digest Config: per-recipient subscription rows. Cadence is one of
// 'daily' (sends each weekday morning for the previous day's data),
// 'weekly' (sends Monday morning for the prior Mon-Fri window), or
// 'monthly' (sends on the 1st for the prior calendar month).
// Format (col F, appended non-destructively like Alert Config's Skip
// Dates -- pre-existing sheets keep their 5-col header and read as
// 'summary'): 'summary' = the KPI-tile digest (default); 'insights' =
// the Insights-report digest (team rollup deltas + a per-agent delta
// table vs the cadence-appropriate prior window).
// Active=FALSE pauses without deleting. Edited by admins by hand;
// no in-app form.
const DIGEST_CONFIG_HEADERS = Object.freeze([
  'Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format',
]);
// Queue Report Subscribers: opt-in recipient list for the automated
// "Daily Call Queue Report" email (the all-departments QCD snapshot for the
// previous workday). One row per email; Active=FALSE pauses without deleting.
// Managed by admins via the Alerts modal's "Daily Call Queue Report" section
// (QueueReportEmail.gs); the report is company-wide, so there is no per-dept
// column -- every subscriber receives the full all-departments report.
const QUEUE_REPORT_SUBSCRIBERS_HEADERS = Object.freeze([
  'Email', 'Active', 'Notes', 'Cc',
]);
// Company Holidays (H1): the operator-curated "the company is closed" list,
// ONE range per row in the Skip Dates grammar (`2026-12-25` or
// `2026-11-26..2026-11-27`; a comma list in one cell also parses). It is the
// PRIMARY source behind getCompanyHolidayRanges_ (Util.gs) -- the
// `COMPANY_HOLIDAYS` Script Property is the FALLBACK, consulted only while
// the sheet is absent or has no active row -- so the list lives where an
// external reader can see it: team-tools reads this tab from the same
// workbook (Operator State #68) to keep its "previous workday" math on the
// same calendar as the dashboard's. Active blank = TRUE (the Access Control
// blank-Role convention); FALSE parks a row without deleting it. The Dates
// column is plain-text pinned at creation (setup) because Sheets coerces a
// lone `2026-12-25` to a Date; the reader ALSO tolerates a coerced Date cell
// by formatting it in the SPREADSHEET's tz (INV-02 twin).
// Exception Days (owner 2026-10-22): days whose data is real but unfair to
// judge by (an 8x8 outage). One date per row; Departments blank (or ALL) =
// every department, else a comma list of roster dept names; Active blank =
// TRUE. Read by getExceptionDays_ (Util.gs), written by the admin editor
// (ExceptionDays.gs). Every windowed figure EXCLUDES these days -- counts as
// well as rates -- and every report says so (Operator State #81). The Date
// column is plain-text pinned at creation, like Company Holidays.
const EXCEPTION_DAYS_HEADERS = Object.freeze(['Date', 'Departments', 'Reason', 'Active', 'Added By', 'Added At']);
// Partial Days (P7, owner 2026-11-16; Operator State #94): an AGENT's day that
// should count as less than a whole day in the per-day figures -- they left
// early, were in training, covered a meeting. One row per (date, agent);
// Credit is the share of a day they were present (PARTIAL_DAY_CREDITS_).
// RULE A (owner-confirmed): only the DIVISOR of a per-day figure changes --
// answered per day and outbound per day divide by CREDITED days. Calls are
// never removed and no total or rate moves; the attendance ("17.5 of 22
// workdays, 9 partial") is shown beside the figure, and a per-day figure is a
// dash below PARTIAL_DAY_MIN_CREDITED_ credited days. Read by getPartialDays_
// (Util.gs), written by the admin editor (PartialDays.gs). The Reason is one
// of PARTIAL_DAY_REASONS_ and never leaves the admin editor (managers and
// agents see the mark, not why). The Date column is plain-text pinned.
const PARTIAL_DAYS_HEADERS = Object.freeze(['Date', 'Agent', 'Credit', 'Reason', 'Added By', 'Added At']);
// P11 (owner 2026-11-17): the audit trail of the callback worklist's phone-
// number lookups (CallbackWorklist.gs) -- who asked, when, for which call, and
// how it ended. It NEVER holds a number. Append-only; Call Date + Call ID are
// plain-text pinned (a 13-digit id coerces to a Number otherwise).
const CALLBACK_NUMBER_LOG_HEADERS = Object.freeze(['Timestamp', 'User', 'Role', 'Department', 'Call Date', 'Call ID', 'Result']);
const PARTIAL_DAY_CREDITS_ = Object.freeze([0, 0.25, 0.5, 0.75]);
const PARTIAL_DAY_REASONS_ = Object.freeze(['Partial shift', 'Training', 'Meeting', 'Leave', 'Other']);
const PARTIAL_DAY_MIN_CREDITED_ = 1;
// P9 (#94): suggestions of likely partial days, for the admin to confirm.
// The read looks back this many days (the per-call journeys are kept about
// that long), judges an agent only with this many workdays of history and a
// usual first-to-last-call span of at least this many hours (a manager or a
// part-timer has no "usual day" to fall short of), and lists at most this many.
const PARTIAL_SUGGEST_DAYS_ = 90;
const PARTIAL_SUGGEST_MIN_DAYS_ = 5;
const PARTIAL_SUGGEST_MIN_USUAL_HOURS_ = 4;
const PARTIAL_SUGGEST_MAX_ = 200;
// A suggestion the admin dismissed is stored as a row with Credit 1 and this
// reason. A credit of 1 is not a mark (partialDayFromRow_ refuses it), so the
// row changes no figure and no cache key -- it only stops the suggestion
// coming back.
const PARTIAL_DAY_REVIEWED_REASON_ = 'Reviewed: whole day';
const COMPANY_HOLIDAYS_HEADERS = Object.freeze([
  'Dates', 'Label', 'Active', 'Notes',
]);
// Dashboard Standards (H2): the dashboard's RESOLVED display standards,
// PUBLISHED for external readers -- one row per roster dept plus a `*` row
// carrying the global standard: the answer target + amber band every
// dept-context tint resolves through (`getAnswerStandardFor_`, Operator
// State #37) and the effective `TEAM_AVG_EXCLUDES` list (INV-26). The
// dashboard NEVER reads this sheet -- the Script Properties + seeds stay the
// truth; the sheet is a serialization rewritten by `publishDashboardStandards_`
// from setup(), `saveAnswerTargets` and the Dept Config save/remove verbs, so
// a reader that only sees the workbook (team-tools, Operator State #68) can
// tint the same rate against the same number. The Health page's
// `dashboard-standards` row warns when the sheet has drifted from the live
// resolution (a property edited by hand in the editor, or a dept added to the
// roster since the last publish). Team Avg Excludes is comma-joined and
// plain-text pinned at creation (the coerced-cell class).
const DASHBOARD_STANDARDS_HEADERS = Object.freeze([
  'Department', 'Answer Target', 'Amber Band', 'Team Avg Excludes', 'Published At', 'Published By',
]);
// Agent Alias Overrides: persistent rename map used by the CDR
// pipeline's loadRosterCanonicalNames_ on every build. Each row
// says "if you see this raw name from the CDR feed, write it under
// this canonical roster name." Maintained by admins via the Orphan
// Fix modal; manual edits via the sheet are also fine.
//   Old Name      = the raw name we keep seeing as an orphan
//   Canonical Name = the roster name to consolidate it under
//   Active         = TRUE/FALSE (pause without deleting)
const AGENT_ALIAS_OVERRIDES_HEADERS = Object.freeze([
  'Old Name', 'Canonical Name', 'Active', 'Added By', 'Added At', 'Notes',
]);
// Orphan Fix Log: append-only audit trail of admin-driven orphan
// fixes (alias adds + backfill renames). Affected Rows is the
// number of DQE Historical Data rows changed by a backfill rename,
// 0 for alias-only additions.
const ORPHAN_FIX_LOG_HEADERS = Object.freeze([
  'Timestamp', 'Admin', 'Action', 'From Name', 'To Name',
  'Affected Rows', 'Notes',
]);
// Dept Config: admin-authored, no-redeploy overrides for the per-dept
// maps that used to be hardcoded constants below (DEPT_QCD_QUEUES,
// OVERVIEW_PARENT_OF, TEAM_AVG_EXCLUDES). Written ONLY by the admin
// Dept Config modal (DeptConfig.gs) -- a config write path, so it is
// admin-gated (assertAdmin_) per INV-01 but does NOT mutate DQE
// Historical Data. Read by the accessors getDeptQcdQueues_ /
// getOverviewParentMap_ / getTeamAvgExcludes_ in DeptConfig.gs, which
// layer the sheet OVER the frozen constants: a non-empty field in an
// Active row overrides the constant for that dept; an empty field
// falls back to the constant. Missing/absent sheet => pure constant
// behavior (so pre-setup installs are unaffected). See INV-54.
//   Department        = dept name; must match a DO NOT EDIT! header
//   QCD Queues        = comma-separated A_Q_* queue names (overrides DEPT_QCD_QUEUES[dept])
//   Overview Parent   = parent dept name (overrides OVERVIEW_PARENT_OF[dept]); blank = no nesting override
//   Team Avg Excludes = comma-separated roster names (overrides TEAM_AVG_EXCLUDES[dept])
//   Queue Ext Overrides = comma-separated digit extensions (overrides DEPT_QUEUE_EXT_OVERRIDES[dept]); REPLACES the data-derived queue-ext set for scope/sentinel matching
//   Active            = TRUE/FALSE (pause without deleting)
//   Inbound Queue Aliases = comma-separated RAW inbound queue names (the
//     A_Q_* / "Backup CSR" spellings the phone system emits into
//     inbound_calls.entry_queue/final_queue) that belong to this dept but
//     differ from its QCD-canonical names. Unioned with queuesForDept_ ONLY
//     for the per-dept Inbound report + per-call journey attribution, to
//     bridge the two queue-name spaces (e.g. CSR's raw "A_Q_CSR" vs QCD
//     "A_Q_CustomerSuccess"). Appended at the END (non-destructive: pre-
//     existing 9-col prod sheets keep working; readDeptConfigRows_ reads it
//     positionally, empty until an admin fills it). See INV-54.
//   Final Dept Labels = comma-separated RAW CDR "Departments" ORG-CHART strings
//     (`Customer Success`, `Patient Intake - Supplies`, ...) that belong to this
//     dept. A THIRD upstream name space -- not a queue name. Read ONLY by
//     getFinalDeptLabels_ -> inboundDeptPredicate_'s answered-on-hold arm, which
//     matches inbound_calls.final_dept case-insensitively. The accessor ALWAYS
//     prepends the dept's own name, so a blank field = the pre-2026-07 behavior
//     (strictly additive). Why it exists: no CDR label matches a dashboard dept
//     header in this install, so that arm had never fired. Appended at the END
//     (col 11), same non-destructive rules as Inbound Queue Aliases. See INV-54.
const DEPT_CONFIG_HEADERS = Object.freeze([
  'Department', 'QCD Queues', 'Overview Parent', 'Team Avg Excludes',
  'Queue Ext Overrides', 'Active', 'Updated By', 'Updated At', 'Notes',
  'Inbound Queue Aliases', 'Final Dept Labels',
]);
// Report Usage: append-only telemetry of report opens, written by
// Util.gs::logReportUsage_ from the public report endpoints. This is
// the documented INV-01 TELEMETRY CARVE-OUT: append-only, fixed
// schema, no user-controlled free text (Report is a code constant;
// Department is validated against real depts before logging), and
// best-effort (a missing sheet or a write failure silently no-ops --
// telemetry must never block or fail a report). Exists to give the
// report-consolidation decisions (PR/CR retirement) real usage
// evidence. Readers: SystemHealth.gs::computeReportUsageSummary_
// (the Health page's "Report usage (last 30 days)" section -- runs /
// unique users / manager runs / cache-hit rate per report), or the
// operator directly in the sheet (pivot by Report / Email).
const REPORT_USAGE_HEADERS = Object.freeze([
  'Timestamp', 'Report', 'Department', 'Role', 'Email', 'Cache Hit',
]);

// Layout of the "DO NOT EDIT!" roster sheet. Centralized so a future
// row/column shift is a one-line edit. The right-block (departments +
// agents) starts at column F. The dept block ends at the first blank
// cell in the header row -- columns past that gap (currently X-AG)
// hold unrelated reference data that should be ignored.
const ROSTER = Object.freeze({
  HEADER_ROW: 1,         // dept names + left-block "Call Queue" headers
  DATA_START_ROW: 2,     // agent names + queue/extension rows begin here
  DEPT_FIRST_COL: 6,     // column F
  QUEUE_NAME_COL: 1,     // column A: queue name
  QUEUE_EXT_COL: 2,      // column B: comma-separated extensions
});

// P5 (owner 2026-11-13): CUSTODIAL departments. A roster column that exists
// so people with call records who belong to no call-handling team
// (administrative roles, leadership) have a home -- their names canonicalize
// (INV-24), they leave the Outlier Fix list, and their direct calls are
// credited to a department. It is NOT a team to be measured, so the
// surfaces that walk EVERY department skip it: the Overview (it is listed in
// OVERVIEW_HIDDEN_DEPTS, which also keeps it out of the company aggregate),
// the coaching flags and gates, and cache warming. Everything keyed on a
// department by NAME still works for it (My Department, the reports, Access
// Control). The header must read exactly this; see Operator State #93.
// ENFORCED by custodial-dept.test.js (the hidden-list membership included).
const CUSTODIAL_DEPTS = Object.freeze(['Other']);

/** PURE. Is `dept` a custodial roster column (P5)? Exact header match. */
function isCustodialDept_(dept) {
  return CUSTODIAL_DEPTS.indexOf(String(dept == null ? '' : dept)) !== -1;
}

// Column positions in the "DQE Historical Data" sheet (1-indexed).
// Centralized so a column shift is a one-line edit. Row 1 is headers;
// data starts in row 2.
const HISTORICAL_COLS = Object.freeze({
  MONTH_YEAR: 1,         // A
  DATE: 2,               // B
  AGENT: 3,              // C
  QUEUE_EXT: 4,          // D - comma-separated extensions
  TOTAL_UNIQUE: 5,       // E
  TOTAL_RUNG: 6,         // F
  TOTAL_MISSED: 7,       // G
  TOTAL_ANSWERED: 8,     // H
  TTT: 9,                // I - H:MM:SS
  ATT: 10,               // J - H:MM:SS
  TIME_SLOTS_START: 11,  // K - first half-hour time-slot column
  TIME_SLOTS_END: 29,    // AC - last half-hour time-slot column
  ABANDONED_PARENT_IDS: 30,   // AD
  ABANDONED_MISSED_TIMES: 32, // AF
  AVG_ABD_WAIT: 33,      // AG - H:MM:SS
  CSR_AVG_ABD_WAIT: 34,  // AH - H:MM:SS
  // Sub-queue Phase 1: per-queue breakdown of THIS row's figures, as JSON
  // keyed by raw queue name ({"A_Q_CSR":{u,r,m,a,t,n,mt}, ...}). Cols A-AH keep
  // their all-queue meaning as the rollup, so this is purely additive.
  // '' = never computed (a row built before Phase 1, or an INV-23 queue
  // sentinel); '{}' = computed with nothing in the work window. Backfill is
  // cheap inside the ~14-day Call_Legs retention; past it the date's source
  // CSV must be re-imported first (Operator State #40 / #56).
  QUEUE_SPLIT: 35,       // AI - JSON
  // Batch 3 (owner note #5): the AFTER-HOURS pair -- legs starting in the
  // half-hour after the work window (3:00-3:30 PM PST = 5:00-5:30 PM CST, a
  // hard cutoff). Additive: A..AI keep their in-window meaning. AK is INTEGER
  // SECONDS, not H:MM:SS (no INV-02 duration-cell trap). No dashboard reader
  // yet -- capture only, so the 14-day Call_Legs window is not lost while the
  // display is designed (Operator State #60).
  AFTER_HOURS_ANSWERED: 36,   // AJ - integer count
  AFTER_HOURS_TTT_SEC: 37,    // AK - integer seconds
});

// Sentinel written into abandoned-ID/time cells (AD/AE/AF) whose original
// comma-joined values were LOST to the Sheets number-coercion bug (multi-value
// strings coerced past 2^53; see sheetRepairs.js / neonbackfill.js in cdr-report
// + the read-side classifyAbandonedCell_ in Util.gs). Distinguishes "data was
// corrupted, rebuild from Raw Data" from a genuinely-empty "0 abandoned" cell,
// and is NEVER split-and-counted as a real call ID. Must match the literal used
// by the cdr-report sanitizer/repair.
const DQE_ABANDONED_LOST_SENTINEL = '#REBUILD';

// Column positions in the "QCD Historical Data" sheet (1-indexed).
// Sheet is written by apps-script/cdr-import/autoImport.js
// (processIntegratedHistory's QCD block); schema is one row per
// (dept, callSource, date) tuple. Total Calls source carries the
// daily totals; other sources break down by call origin.
const QCD_HISTORICAL_COLS = Object.freeze({
  MONTH_YEAR:     1,     // A
  WEEK:           2,     // B
  DATE:           3,     // C
  CALL_QUEUE:     4,     // D - raw queue names (A_Q_CustomerSuccess, A_Q_Sales, Backup CSR, etc.)
  CALL_SOURCE:    5,     // E - "Total Calls" | "CSR" | "Ad-campaign" | "New Call Menu" | "Non-CSR (internal)"
  TOTAL_CALLS:    6,     // F
  TOTAL_ANSWERED: 7,     // G
  ABANDONED:      8,     // H
  LONGEST_WAIT:   9,     // I - H:MM:SS
  AVG_ANSWER:    10,     // J - H:MM:SS
  ABANDONED_PCT: 11,     // K - 0..1 (decimal, NOT percent)
  VIOLATIONS:    12,     // L - count of days/sources where abandonedPct exceeded the
                         //     pipeline gate (QCD_VIOLATION_ABANDON_RATE in cdr-import
                         //     autoImport.js -- 4% since 2026-08, 5% before; rows keep
                         //     the flag they were written with)
});

// The company abandoned-% DISPLAY standard, in percent points. Every tint /
// headline / email tier that judges an abandon rate reads this (the client
// copy is ABANDON_STANDARD_ in script-1-core.html -- keep the two in sync,
// cross-file-pins.test.js pins them equal). Owner 2026-08: lowered 5 -> 4,
// matching the pipeline's QCD_VIOLATION_ABANDON_RATE gate above (col L doc).
const ABANDON_STANDARD_PCT = 4;

// Fallback timezone for formatting Date objects from spreadsheet
// cells when the spreadsheet's own TZ isn't passed explicitly.
// Production reads in computeSummary_ pass the spreadsheet's TZ
// (via getSpreadsheetTimeZone) so this fallback is rarely used.
// Set to America/Chicago to match appsscript.json runtime TZ.
const TZ = 'America/Chicago';

// CacheService TTL for aggregated department results.
// Kept at 5 min for freshness-sensitive lookups (latest-data date + the
// header freshness pill) so today's morning ingest surfaces promptly.
const CACHE_TTL_SECONDS = 5 * 60;

// Longer TTL for the heavy per-(dept,range) report aggregations
// (My Department summary, Overview, Individual / Insights / Missed,
// active-agents picker). DQE data updates once daily, so a long cache is
// safe for historical windows: a NEW data day moves the default To date,
// which is a NEW cache key, so fresh mornings never serve yesterday's blob.
// R24 (owner: Neon monthly TRANSFER cap exhausted): raised 30 min -> 6 h
// (CacheService's max, the qcdAll precedent) -- each cached serve is a Neon
// fetch that never happens, multiplying the egress cuts in the read path.
// Tradeoff: ad-hoc admin corrections (orphan renames, DQE rebuilds, a
// mid-day force re-import) can take up to this long to appear in cached
// views that aren't explicitly busted on write. Orphan Fix already busts
// the relevant caches; a Dept Config save busts COMPANY_OVERVIEW_CACHE_KEY.
const REPORT_CACHE_TTL_SECONDS = 6 * 3600;
// GCA (broad-scan 2026-11-09, Batch 6): the TTL for a payload that is correct
// to SERVE but known to be short of what the next read would give -- a Neon
// side-read that failed, or per-call tables that stop before the date the key
// is anchored on. Not caching it at all would make every request recompute
// through an outage (and re-read Neon, the R24 transfer cap); pinning it for
// the 6 h tier hides the recovery. Ten minutes bounds both.
const DEGRADED_CACHE_TTL_SECONDS = 600;

// Shorter TTL for identity/access lookups so new managers don't have to
// wait 5 minutes after being added to the Access Control sheet.
const AUTH_CACHE_TTL_SECONDS = 60;

// Override: which queue extensions count as belonging to a given dept,
// for the queue-overlap agent match -- which off-roster agents are
// recognized as this dept's queue-only FLOATERS (INV-53: computeSummary_'s
// floater rows, the IR / Insights floater pickers). Use when a dept's
// agents ring across queues that belong to OTHER depts -- without an
// override, the data-derived fallback would count those other queues'
// agents as this dept's floaters. (It no longer feeds the Missed report's
// queue-only abandoned section: since R6 / R8-1 a sentinel row is
// attributed by queue NAME -- missedSentinelQueueNameSet_ -- not by ext.)
//
// Most depts have a single queue, so the data-derived fallback (queue
// extensions observed on this dept's roster agents' col D) is fine and
// no entry is needed here. Add an entry only when a dept's agents cover
// queues that should NOT count toward this dept.
//
// Entries here REPLACE the derived set entirely for that dept.
const DEPT_QUEUE_EXT_OVERRIDES = Object.freeze({
  // CSR's CSR agents also ring on A_Q_Spanish (ext 138), but Spanish
  // metrics are tracked separately and should not be folded into CSR.
  'CSR': ['103', '108', '1003'],   // A_Q_CSR, A_Q_Intake, Backup CSR
});

// Per-dept QCD queue mapping. `QCD Historical Data`'s `Call Queue`
// column (col D) carries raw queue names like "A_Q_CSR" / "Backup CSR",
// NOT dashboard dept names like "CSR" -- the legacy `buildTable4` in
// dqe-report/DQEdashboard.js had a misleading filter that suggested
// otherwise. To filter QCD rows for a dashboard dept, look up the
// list of queue names here.
//
// Used by:
//   - QCDReport.gs (per-dept ranged report)
//   - CompanyOverview.gs::computeQcdSnapshots_ (per-dept tile snapshot)
//   - Data.gs::computeSummary_ (My Department's daily QCD snapshot)
//
// Values are exact strings from the QCDR Output sheet's column A,
// which the import pipeline writes to `QCD Historical Data` col D.
// Verify against the actual sheet after a fresh ingest; add or edit
// rows here as new depts come online.
const DEPT_QCD_QUEUES = Object.freeze({
  'CSR':       ['A_Q_CustomerSuccess', 'A_Q_Intake', 'Backup CSR'],
  'Sales':     ['A_Q_Sales'],
  'PAP':       ['A_Q_PAP'],
  'Power':     ['A_Q_PowerChairs'],
  'PAK':       ['A_Q_PAK'],
  'Resupply':  ['A_Q_Resupply'],
  'Spanish':   ['A_Q_Spanish'],
  'Billing':   ['A_Q_Billing'],
  'Denials':   ['A_Q_Denials'],
  'Service':   ['A_Q_Service'],
  'FieldOps':  ['A_Q_FieldOps', 'A_Q_BackUp_FieldOps', 'A_Q_FieldOps_Power'],
  // Sub-queue rollup: viewing a PARENT dept (per OVERVIEW_PARENT_OF
  // in CompanyOverview.gs) automatically expands to include its
  // children's queues -- so Sales picks up PAP's queues, Power
  // picks up PAK's, CSR picks up Spanish's. Each child dept still
  // gets its own listing here so the child's own modal works.
  // Implemented in queuesForDept_ (QCDReport.gs); CompanyOverview
  // and Data.gs go through the same helper so all three QCD
  // readers stay consistent.
});

// Per-dept agent names excluded from the Individual Report's team
// average (numerator AND denominator). Used for managers who are on
// the roster but only take a token number of calls -- including them
// drags the team-avg unrealistically low.
//
// Match must be EXACT (case + whitespace) against the agent's roster
// name. To exclude the same person from multiple depts, list them
// under each dept.
const TEAM_AVG_EXCLUDES = Object.freeze({
  // CSR's manager is on the roster but takes only a token number of
  // calls; including in the average drags it artificially low.
  'CSR': ['Robin Choudhury'],
});

/**
 * Human-readable work-window strings surfaced as a pill on the My
 * Department page so managers see at a glance what time-of-day the
 * Rung / Missed / Answered / TTT / ATT columns are scoped to. The
 * pipeline's source-of-truth lives in cdr-import's buildDQEHistoricalData.js
 * (DQE_WINDOW_START / DQE_WINDOW_END, per INV-06). If those upstream
 * constants ever change, sync these strings too -- the dashboard
 * doesn't read the constants directly because they're in a sibling
 * Apps Script project, but they need to agree.
 */
const DASHBOARD_WORK_WINDOW = Object.freeze({
  pst: '6:30 AM – 3:00 PM PST',
  cst: '8:30 AM – 5:00 PM CST',
});
// Batch 3: the AFTER-HOURS window's display mirror -- the pipeline's
// DQE_WINDOW_END..DQE_AFTER_HOURS_END, pinned against those constants by
// cross-file-pins (the INV-06 family). No surface renders it yet.
const DASHBOARD_AFTER_HOURS_WINDOW = Object.freeze({
  pst: '3:00 PM – 3:30 PM PST',
  cst: '5:00 PM – 5:30 PM CST',
});
// R49: the CSR queue family starts HALF AN HOUR EARLIER (owner ruling
// 2026-09-16) -- the pipeline's DQE_EARLY_WINDOW_START..DQE_WINDOW_END, for
// the queues in DQE_EARLY_QUEUES only. Pinned against those constants by
// cross-file-pins (the INV-06 family). Only the agent page states it (CL-8,
// agentWorkWindow_, naming the queues): the work-window pill
// (#work-window-pill) still shows the standard window for every viewer, which is right for 10 of 14 depts and understates the CSR family's
// by 30 minutes. Making the pill queue-aware is a follow-on -- a dept can
// draw on several queues, so it is a per-dept question the pill cannot answer
// from one constant.
const DASHBOARD_EARLY_WINDOW = Object.freeze({
  pst: '6:00 AM – 3:00 PM PST',
  cst: '8:00 AM – 5:00 PM CST',
  queues: Object.freeze(['A_Q_CSR', 'A_Q_Intake', 'Backup CSR', 'A_Q_Spanish']),
});

/**
 * The SAME window as the strings above, in the machine-comparable form
 * `inbound_calls.call_start` uses: zero-padded 'HH:MM:SS' in RAW PST (the
 * inbound capture stores the CDR's native wall-clock and does NOT apply the
 * +2h PST->CST shift the DQE slot pipeline does). Half-open [start, end),
 * matching the pipeline's `startPST >= DQE_WINDOW_START && startPST <
 * DQE_WINDOW_END`.
 *
 * INV-06 SYNC OBLIGATION -- this is the THIRD copy of the window (the
 * pipeline's numeric constants in cdr-import/buildDQEHistoricalData.js are
 * the source of truth; the strings above are the display mirror; these are
 * the query mirror). All three must agree. Kept as text so it drops straight
 * into a SQL comparison against `call_start` with no TZ conversion --
 * zero-padded 24h times compare correctly lexicographically.
 *
 * Why it exists: QCD's Abandoned column is work-window-scoped, `inbound_calls`
 * captures around the clock, and comparing the two unfiltered overstated the
 * inbound side. See docs/known-issues.md "QCD Abandoned vs inbound_calls
 * abandons". Out-of-window calls are RESEARCH data (owner ruling), never a
 * dept metric -- report them separately, never fold them into a dept total.
 */
const INBOUND_WORK_WINDOW_PST = Object.freeze({
  start: '06:30:00',
  end:   '15:00:00',
  // PC-9 (broad-scan 2026-10-01, owner ruling: implement): the R49 floor in
  // the query mirror. A call whose ENTRY queue is in the CSR family
  // (DASHBOARD_EARLY_WINDOW.queues, plus the canonical side of any Dept Config
  // `raw=canonical` pair for them -- capture rewrites entry_queue, R8-N) counts
  // from 06:00, as DQE has since R49. Per QUEUE, never per dept (R49 rule 1).
  earlyStart: '06:00:00',
});

/**
 * Returns the SPREADSHEET_ID Script Property. Throws a clear error if
 * unset so first-run misconfiguration is obvious in the execution log.
 */
function getSpreadsheetId_() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id) {
    throw new Error(
      "Script Property 'SPREADSHEET_ID' is not set. " +
      "Open Project Settings > Script Properties, add SPREADSHEET_ID with " +
      "the CDR Report spreadsheet ID, then re-run."
    );
  }
  return id;
}

// DL-7 (broad-scan 2026-10-01): PER-EXECUTION memos for the two reads almost
// every request makes before it can even check a cache -- the workbook open and
// the DO NOT EDIT! roster block. An admin's cache HIT used to pay three-plus
// openById calls and as many roster reads (the dept set, the access gate per
// dept, the roster hash), and an Overview compute one open + one roster read
// PER DEPT. Apps Script globals reset between executions, so neither can
// outlive the request that filled it; within one, a write to the roster busts
// it (bustRosterMemo_, appendRosterEntry_). resetWorkbookMemos_ is the
// execution boundary the test harness calls before every entry point.
var OPEN_SS_MEMO_ = null;       // { id, ss }
var ROSTER_BLOCK_MEMO_ = null;  // rosterDeptBlock_()'s { depts, cells }
function resetWorkbookMemos_() { OPEN_SS_MEMO_ = null; ROSTER_BLOCK_MEMO_ = null; }
function bustRosterMemo_() { ROSTER_BLOCK_MEMO_ = null; }

function openSpreadsheet_() {
  const id = getSpreadsheetId_();
  if (OPEN_SS_MEMO_ && OPEN_SS_MEMO_.id === id) return OPEN_SS_MEMO_.ss;
  const ss = SpreadsheetApp.openById(id);
  OPEN_SS_MEMO_ = { id: id, ss: ss };
  return ss;
}

/**
 * DL-7: the DO NOT EDIT! dept block -- the header names up to the first blank
 * (the INV-11 layout; the insurance block past the gap is ignored) and the data
 * cells beneath them -- in ONE range read, memoized per execution
 * (ROSTER_BLOCK_MEMO_, Config.gs). getAllDepartments_, getRosterForDepartment_
 * and rosterAllDeptsHash_ all derive from it and return FRESH objects, so the
 * memo itself is never handed out. `cells[r][c]` is dept `depts[c]`'s row r.
 */
function rosterDeptBlock_() {
  if (ROSTER_BLOCK_MEMO_) return ROSTER_BLOCK_MEMO_;
  const out = { depts: [], cells: [] };
  const sheet = openSpreadsheet_().getSheetByName(SHEETS.ROSTER);
  const lastCol = sheet ? sheet.getLastColumn() : 0;
  if (sheet && lastCol >= ROSTER.DEPT_FIRST_COL) {
    const lastRow = Math.max(sheet.getLastRow(), ROSTER.HEADER_ROW);
    const grid = sheet.getRange(ROSTER.HEADER_ROW, ROSTER.DEPT_FIRST_COL,
                                lastRow - ROSTER.HEADER_ROW + 1, lastCol - ROSTER.DEPT_FIRST_COL + 1).getValues();
    const header = grid[0] || [];
    for (let i = 0; i < header.length; i++) {
      const v = String(header[i] || '').trim();
      if (!v) break; // first blank ends the dept block
      out.depts.push(v);
    }
    out.cells = grid.slice(ROSTER.DATA_START_ROW - ROSTER.HEADER_ROW);
  }
  ROSTER_BLOCK_MEMO_ = out;
  return out;
}

/**
 * R7 (G-3): admin UI-surface toggles. An admin lists keys in the `UI_FLAGS`
 * Script Property (comma-separated; managed from the Health page's
 * "UI surface toggles" editor) to HIDE a client surface for ALL viewers while
 * something is being fixed or investigated. Presentation-only by design: no
 * server compute, cache, or auth gate changes — the flags ride into the page
 * as `window.__UI_FLAGS__` (renderDashboard_) and apply via
 * `body[data-ui-flags~="key"]` CSS rules in styles.html (plus a couple of
 * fetch gates in script.html so hidden sections don't still fetch). Viewers
 * pick up a change on their next page load — no redeploy.
 *
 * CURATED registry: unknown keys in the property are silently dropped
 * (uiFlagsSanitize_, the Skip Dates tolerant-grammar discipline). Adding a
 * surface = a key here + a CSS rule (styles.html) + an optional fetch gate.
 */
const UI_FLAG_SURFACES = Object.freeze({
  'dept-team-strip':     'My Department — team summary strip',
  'dept-queue-tiles':    'My Department — Queue calls / Abandoned % tiles',
  'dept-missed-section': 'My Department — Missed Calls section',
  'dept-qcd-side':       'My Department — Queue Call Data side card',
  'dept-team-rings':     'My Department — Team Rings Data side card',
  'ov-user-table':       'Overview — dept agent mini-table',
  'ins-heatmap':         'Insights — abandon heatmap (admin panel)',
  'ins-queue-health':    'Insights — Queue health section',
  'report-headlines':    'Reports — answer-first summary banners (On track / Watch)',
});

/**
 * RP-1 (Operator State #99): admin PAUSE switches for a whole report family.
 * Unlike UI_FLAGS (which hides a surface for EVERYONE, presentation only), a
 * paused family is withheld from every NON-ADMIN viewer at the SERVER -- the
 * report resolvers refuse, the Overview strip drops the field, the agent panel
 * leaves the list out -- and every place a manager would have seen it shows an
 * "under construction" note instead (client: reportPaused_, script-2-chrome).
 * Admins keep seeing the real data, so the reports can be rebuilt (a phone-
 * system move) while managers are told plainly that the section is not ready.
 *
 * Stored in two Script Properties, managed from the Health page's "Paused for
 * managers" editor (getReportPauses / saveReportPauses, SystemHealth.gs):
 *   REPORTS_PAUSED       comma list of keys below; unset = nothing paused
 *   REPORTS_PAUSED_NOTE  optional sentence shown after "... is under construction."
 * A read failure FAILS OPEN (nothing paused): this is a courtesy switch over
 * data that has already been released, not an access-control gate -- the
 * release gates (OUTBOUND_VETTING_GATE_, DIRECT_VETTING_GATE_) stay the
 * fail-closed ones. Viewers pick a change up on their next page load; the
 * server refuses from the next request. Unknown keys are dropped.
 */
const REPORT_PAUSE_KEYS = Object.freeze({
  outbound: 'Outbound call reporting',
  direct:   'Direct call reporting',
});
var REPORT_PAUSE_NOTE_MAX_ = 200;
// Per-execution memo (the harness restores every *MEMO* global per call).
var REPORT_PAUSES_MEMO_ = null;

/** Pure: comma-list/array -> deduped, registry-valid pause keys. */
function reportPausesSanitize_(raw) {
  var toks = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(',');
  var out = [], seen = {};
  for (var i = 0; i < toks.length; i++) {
    var k = String(toks[i] || '').trim().toLowerCase();
    if (k && Object.prototype.hasOwnProperty.call(REPORT_PAUSE_KEYS, k) && !seen[k]) {
      seen[k] = true; out.push(k);
    }
  }
  return out;
}

/** Pure: the optional note -- one line of plain text, capped. */
function reportPauseNoteSanitize_(raw) {
  var s = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return s.length > REPORT_PAUSE_NOTE_MAX_ ? s.slice(0, REPORT_PAUSE_NOTE_MAX_).trim() : s;
}

/** { keys, note } as stored. Never throws; a failed read is "nothing paused". */
function getReportPauses_() {
  if (REPORT_PAUSES_MEMO_) return REPORT_PAUSES_MEMO_;
  var res = { keys: [], note: '' };
  try {
    var props = PropertiesService.getScriptProperties();
    res = { keys: reportPausesSanitize_(props.getProperty('REPORTS_PAUSED')),
            note: reportPauseNoteSanitize_(props.getProperty('REPORTS_PAUSED_NOTE')) };
  } catch (e) { res = { keys: [], note: '' }; }
  REPORT_PAUSES_MEMO_ = res;
  return res;
}

/** True when `key` is paused AND this viewer is not an admin. */
function reportPausedFor_(key, user) {
  if (!user || user.role === 'admin') return false;
  return getReportPauses_().keys.indexOf(key) !== -1;
}

/**
 * BRF-1 (owner 2026-12-11): the Insights ranked brief (the UX-2 accordion) is
 * an ADMIN trial until this switch is on; then managers get it too, and an
 * admin's View-as preview shows it. Presentation only -- the Insights payload
 * is the same for every role, so the server enforces nothing here. Fail
 * CLOSED: an unreadable property keeps it admin-only. Set from the Health
 * page ("Released to managers", saveInsightsBriefRelease).
 */
var INSIGHTS_BRIEF_MANAGERS_PROP_ = 'INSIGHTS_BRIEF_MANAGERS';
function insightsBriefManagersEnabled_() {
  try {
    return String(PropertiesService.getScriptProperties().getProperty(INSIGHTS_BRIEF_MANAGERS_PROP_) || '') === 'true';
  } catch (e) { return false; }
}

/** The sentence a refused request carries (the client has its own copy). */
function reportPausedMessage_(key) {
  var note = getReportPauses_().note;
  return (REPORT_PAUSE_KEYS[key] || 'This report') + ' is under construction. '
    + (note || 'It will be back soon.');
}

// SIG-8: per-call reads Neon accepted a connection for and did not answer
// (perCallReadFailed_, NeonRead.gs -> the Health page's `percall-read` row).
var PERCALL_READ_FAILS_PROP_ = 'NEON_PERCALL_READ_FAILS';
var PERCALL_READ_WINDOW_MS_ = 24 * 3600 * 1000;
var PERCALL_READ_LABELS_ = {
  'outbound': 'Outbound report / callbacks', 'dept-outbound': 'My Department outbound',
  'direct-lines': 'Direct-line callbacks', 'direct': 'Direct Calls report', 'heatmap': 'Abandon heatmap',
  'journey': 'Call path', 'caller-lookup': 'Caller Lookup',
};

/**
 * Answer-rate standards (admin-tunable DISPLAY thresholds).
 *
 * The company answer-% target drives the display/tone layer only --
 * benchmark tints (benchValueCls_), the "On track / Watch" headline tones,
 * the Overview chart baseline, the Insights calendar coloring, the Direct /
 * Inbound tone rails, and the digest verdict pill. Admin-tunable WITHOUT a
 * redeploy via the `ANSWER_TARGETS` Script Property (edited from the Alerts
 * modal's "Answer-rate standards" section), parsed as tolerant `key=value`
 * pairs (the DIAL_IN_LABELS grammar): `global=92, direct=80`. Each surface
 * falls back to `global`; `global` falls back to the seed default below.
 *
 * CURATED registry (the UI_FLAG_SURFACES discipline): unknown keys are
 * silently dropped. `direct` / `inbound` exist because those reports'
 * answer rates are DIFFERENT POPULATIONS (direct-extension calls with the
 * busy carve-out; share-of-inbound-calls) than the queue-call rate the
 * company standard was set for.
 *
 * Deliberately NOT covered: the abandon threshold (ABANDON_STANDARD_PCT
 * above -- a code constant, not a property, because the QCD Violations
 * history is written at import time, INV-50; making it tunable
 * would desync tints from recorded violation counts) and the per-dept
 * ALERT thresholds (Alert Config rows, INV-34 -- already admin-editable).
 */
const ANSWER_TARGET_DEFAULT = 80;   // owner 2026-08: 92 -> 80 company-wide; CSR keeps 92 via the per-dept seed below
const ANSWER_TARGET_SURFACES = Object.freeze({
  global:  'All answer-% surfaces (tints, headlines, chart baseline, digest verdict)',
  direct:  'Direct Call report — direct-extension answer rate (busy-excluded)',
  inbound: 'Inbound report — share of inbound calls answered',
});

// R23 (owner): the answer-% tint is THREE-tier -- green at/above the target,
// AMBER within `band` points below it, red past that. Band is tunable like
// the target (`band=10` in ANSWER_TARGETS; per-dept via DEPT_ANSWER_TARGETS).
const ANSWER_AMBER_BAND_DEFAULT = 10;

// Per-dept answer-standard overrides, layered over the global target/band.
// Seed: CSR keeps the historical 92% with a tight 2-pt amber band (owner
// 2026-08). Admin-tunable without a redeploy via the DEPT_ANSWER_TARGETS
// Script Property -- tolerant `Dept=target/band` pairs (`CSR=92/2`; band
// optional, falls back to the global band). Read via getAnswerStandardFor_.
const DEPT_ANSWER_TARGET_SEED = Object.freeze({
  'CSR': Object.freeze({ target: 92, band: 2 }),
});

// CSR Transfer-% display tiers (the My Department team-strip tile and every
// Transfer % cell): pct <= deep reads deeper-green, < light reads
// light-green, light..amber (INCLUSIVE, AC-5) reads amber, above amber reads
// red. AC-5 (owner 2026-11-04): amber 30-32 %, red above 32 %. Admin-tunable
// via the TRANSFER_TIERS Script Property (`deep=25, light=30, amber=32`);
// read via getTransferTiers_. LOWER is better -- a transfer is a hand-off the
// caller had to sit through.
const TRANSFER_TIERS_DEFAULT = Object.freeze({ deep: 25, light: 30, amber: 32 });

// R25: `CSR Transfer Historical Data` layout (INV-52). The sheet is per-AGENT
// per-DAY: A..G are Month Year | Week | Date | Agent | Trans % | Total Calls |
// Transferred, and H..R are 11 per-QUEUE transfer-DESTINATION columns whose
// labels live in the sheet's own header row (read, never hardcoded -- a
// renamed queue must follow automatically). The dashboard read only A..G for
// years; the detail section reads the full width.
const CSR_TRANSFER_COLS_ = 18;              // A..R
const CSR_TRANSFER_QUEUE_FIRST_COL_ = 8;    // H (1-indexed)
const CSR_TRANSFER_QUEUE_COUNT_ = 11;       // H..R
const CSR_TRANSFER_DATE_COL_ = 3;           // C (1-indexed) -- the window filter

// ── Script Property registry (the store's table of contents) ────────────────
//
// The dashboard project stores well past the settings page's 50-property
// display cap, so "what is this key?" and "is this key still used?" were
// unanswerable from the UI. This registry is the single answer: every Script
// Property the DASHBOARD code reads or writes, keyed to one of three groups.
// The Health page's "All Script Properties (inventory)" section classifies
// the LIVE store against it — a stored key that resolves to no group renders
// as an UNRECOGNIZED warn row (a retired-feature leftover, a manual one-off,
// or an operator typo like a misspelled DQE_READ_SOURCE — the typo surfacing
// is deliberate).
//
// ENFORCED both ways by tests/unit/prop-registry.test.js: every property-key
// literal (and resolvable constant / composed prefix) in the dashboard .gs
// files must be registered, and every registry entry must still be referenced
// by code — so the registry can neither miss a new key nor keep a dead one.
// ADDING A PROPERTY = registering it here in the same commit (the C2 rule).
//
// Groups:
//   operator — config a human sets (identity, secrets, switches, tunables)
//   engine   — outcome/state the code writes itself (never hand-set; see the
//              Operator State scope note — clearing one just re-arms its engine)
//   tool     — editor-run diagnostic inputs (parity/vetting windows); the
//              tools self-clear these after a CLEAN run
//
// SECRET keys must never have their VALUES rendered on any surface — the
// inventory shows key names only, and prop-registry.test.js pins that the
// Health payload never contains a secret's value.
// D-5 (broad-scan 2026-09-17; lives in Config.gs so every selective-load suite sees it): per-execution flag set by the two QCD snapshot
// helpers when their read THREW (both swallow the throw and return a partial /
// null snapshot so the page still renders). The cache puts that embed a
// snapshot -- companyOverview, overviewChartYtd, summary -- check it and SKIP
// the put, the `deptConfigReadFailed_` pattern: a transient throw in the
// 23k-row QCD read otherwise pinned an Overview with no QCD chips and a My
// Department with no Queue panel for the 6 h TTL. `var` so a harness can
// reset it between fixture swaps.
var QCD_SNAPSHOT_READ_FAILED_ = false;
function noteQcdSnapshotReadFailed_(where, e) {
  QCD_SNAPSHOT_READ_FAILED_ = true;
  Logger.log('%s failed (snapshot degraded; caches that embed it will NOT be written this execution): %s',
    where, (e && e.message) ? e.message : e);
}
function qcdSnapshotReadFailed_() { return !!QCD_SNAPSHOT_READ_FAILED_; }
// DATA-3 (broad-scan 2026-09-23): the same per-execution flag for a
// best-effort NON-QCD section whose read threw and came back as the value that
// also means "no rows" -- the CSR Transfer tile's computeCsrTransferRange_
// returned null on a transient sheet timeout, and getDepartmentSummary cached
// that tile-less payload for 6 h. A cache put that embeds such a section
// checks bestEffortReadFailed_() and skips.
var BEST_EFFORT_READ_FAILED_ = false;
function noteBestEffortReadFailed_(where, e) {
  BEST_EFFORT_READ_FAILED_ = true;
  Logger.log('%s failed (section degraded; caches that embed it will NOT be written this execution): %s',
    where, (e && e.message) ? e.message : e);
}
function bestEffortReadFailed_() { return !!BEST_EFFORT_READ_FAILED_; }
// DL-9 (broad-scan 2026-10-01): both flags above are sticky for the WHOLE
// execution, which is right for one request and wrong for CacheWarm: one
// dept's transient QCD throw skipped the put of every dept warmed after it.
// CacheWarm resets them before each payload it warms.
function resetExecReadFailureFlags_() {
  QCD_SNAPSHOT_READ_FAILED_ = false;
  BEST_EFFORT_READ_FAILED_ = false;
  if (typeof QCD_NEON_FELL_BACK_ !== 'undefined') QCD_NEON_FELL_BACK_ = false;   // DATA-4 (QCDReport.gs)
}
// DL-9: per-execution tally of the warmed report caches' OUTCOMES -- a put that
// succeeded ('write') or a serve from an existing entry ('hit'). CacheWarm
// counted calls that RETURNED as "warmed", including every payload a skip rule
// above declined to cache. The four endpoints CacheWarm warms (summary,
// Overview, Insights, the all-dept Queue report) note theirs here.
var REPORT_CACHE_TALLY_ = { write: 0, hit: 0 };
function noteReportCache_(kind) {
  if (kind === 'write' || kind === 'hit') REPORT_CACHE_TALLY_[kind]++;
}
function reportCacheTally_() { return { write: REPORT_CACHE_TALLY_.write, hit: REPORT_CACHE_TALLY_.hit }; }

var PROP_REGISTRY_ = Object.freeze({
  secret: Object.freeze({ NEON_PASS: true, HMAC_SECRET: true }),
  exact: Object.freeze({
    // operator — identity + secrets
    SPREADSHEET_ID: 'operator', ADMIN_EMAILS: 'operator', DASHBOARD_URL: 'operator',
    NEON_HOST: 'operator', NEON_DB: 'operator', NEON_USER: 'operator', NEON_PASS: 'operator',
    HMAC_SECRET: 'operator',
    // operator — switches + config
    DQE_READ_SOURCE: 'operator', QCD_READ_SOURCE: 'operator', CONFIG_SOURCE: 'operator',
    QUEUE_SPLIT_SCOPE: 'operator', AGENT_ROLE_ENABLED: 'operator',
    LOGIN_NOTIFY_ENABLED: 'operator', UI_FLAGS: 'operator',
    REPORTS_PAUSED: 'operator', REPORTS_PAUSED_NOTE: 'operator',   // RP-1, #99
    COMPANY_HOLIDAYS: 'operator', EMAIL_ALIASES: 'operator', DIAL_IN_LABELS: 'operator',
    AGENT_EMAIL_DOMAINS: 'operator', EMAIL_BCC: 'operator', ACCESS_WELCOME_EMAIL: 'operator',
    ANSWER_TARGETS: 'operator', DEPT_ANSWER_TARGETS: 'operator', TRANSFER_TIERS: 'operator',
    NOTIFY_ON_NEW_ESCALATION: 'operator', NOTIFY_PENDING_REVIEW: 'operator',
    ALL_DEPT_NOTIFY_OPT_IN: 'operator',
    ORPHAN_IGNORE_NAMES: 'operator',   // DCA-7: the Outlier Fix "Not an agent" list (setOrphanIgnored)
    // P11: the callback worklist's phone-number lookup (CallbackWorklist.gs, Operator State #95).
    CDR_IMPORT_SS_ID: 'operator', CALLBACK_NUMBERS_MANAGERS: 'operator',
    // Step 5a (Notifications.gs): the manager layer's release switch, and the
    // stored stricter-only values (written by saveNotifyManagerRule).
    NOTIFY_MANAGER_EDIT: 'operator', NOTIFY_MANAGER_RULES: 'operator',
    INSIGHTS_BRIEF_MANAGERS: 'operator',   // BRF-1: the Insights brief released to managers (#100)
    COACHING_DEPT_RULES: 'operator',
    ALERT_REASON_RULES: 'operator',   // Step 5c: the admin-only alert reasons (saveAlertReasonRule)   // Step 5b: per-dept coaching gates (saveCoachingDeptRule)
    NEON_EGRESS_BUDGET_MB: 'operator', NEON_STORAGE_CAP_MB: 'operator',
    // operator — engine flags + tunables
    COACHING_DELIVERY_ENABLED: 'operator',
    DQE_SILENCE_WATCH_ENABLED: 'operator', DQE_SILENCE_HOUR: 'operator',
    DQE_SILENCE_MIN_CALLS: 'operator', DQE_SILENCE_MIN_DAYS: 'operator',
    INGEST_WATCHDOG_ENABLED: 'operator', INGEST_WATCHDOG_HOUR: 'operator',
    INGEST_WATCHDOG_STALE_HOURS: 'operator',
    PIPELINE_WATCH_ENABLED: 'operator', PIPELINE_WATCH_SCAN_ROWS: 'operator',
    NEON_KEEPWARM_ENABLED: 'operator', NEON_KEEPWARM_START_HOUR: 'operator',
    NEON_KEEPWARM_END_HOUR: 'operator',
    NEON_BACKUP_HOUR: 'operator', NEON_BACKUP_KEEP: 'operator',
    NEON_BACKUP_STORE: 'operator',      // 'sheets' forces the Sheets workbook store
    NEON_RESTORE_FILE: 'tool', NEON_RESTORE_APPLY: 'tool',   // restoreNeonBackupFile
    XFER_SAMPLE_FROM: 'tool', XFER_SAMPLE_TO: 'tool',        // sampleTransferAbandons (S2C-2)
    NEON_COVERAGE_DAYS: 'operator', SHEET_COVERAGE_DAYS: 'operator',
    SHEET_COVERAGE_ENABLED: 'operator',
    NEON_RETENTION_ENABLED: 'operator', NEON_RETENTION_JOURNEY_DAYS: 'operator',
    NEON_RETENTION_CALL_DAYS: 'operator', NEON_RETENTION_HISTORY_MONTHS: 'operator',
    // ENG-2: explicit opt-out of the backup gate on the per-call prune steps.
    NEON_RETENTION_WITHOUT_BACKUP: 'operator',
    CACHE_WARM_HOUR: 'operator',
    QUEUE_REPORT_ENABLED: 'operator',
    // R43: the all-departments report's whole-run compute budget (ms). Unset
    // uses QCD_ALLDEPT_BUDGET_MS_DEFAULT; raising it past the ~6 min ceiling
    // just restores the vanishing-run failure it exists to prevent.
    QCD_ALLDEPT_BUDGET_MS: 'operator',
    // engine — outcome/state the code writes itself
    CACHE_WARM_LAST: 'engine', CACHE_WARM_LAST_RESULT: 'engine',
    ALERTS_LAST: 'engine', ALERTS_LAST_RESULT: 'engine',   // O-5: the daily alerts outcome
    ALERTS_RUN_MARKER: 'engine',   // ENG-3: the last business day the daily alerts assessed
    ALERTS_STARTED: 'engine',      // Batch 4 follow-on: an assessment's start (INTERRUPTED check)
    ALERTS_RUN_CLAIM: 'engine',    // ENG-4: the in-flight run claim (two admins' triggers)
    ANSWER_RATE_FORMULA: 'config',                          // DD-2: 'rung' (default) | 'answerable' (H2)
    ANSWER_RATE_PROBE_FROM: 'tool', ANSWER_RATE_PROBE_TO: 'tool',   // DD-2: probeAnswerRateFormulas window
    BRIEF_PROBE_FROM: 'tool', BRIEF_PROBE_TO: 'tool',   // UX-2: probeBriefThresholds window
    COACHING_DELIVERY_LAST: 'engine', COACHING_DELIVERY_LAST_RESULT: 'engine', COACHING_DELIVERY_STARTED: 'engine',   // SF-4
    OUTBOUND_VETTING_LAST: 'engine', OUTBOUND_VETTING_LAST_RESULT: 'engine',   // ST4: the vetting verdict, read by Release readiness
    DIRECT_VETTING_LAST: 'engine', DIRECT_VETTING_LAST_RESULT: 'engine',       // DRL-1: runDirectVettingCheck's verdict, read by Release readiness
    CALLBACK_PROBE_LAST: 'engine', CALLBACK_PROBE_LAST_RESULT: 'engine',       // ST4: the number-lookup probe's verdict
    COACHING_NOTIFY_PENDING: 'engine',
    COMPANY_HOLIDAYS_SHEET_COPY: 'engine',   // ENG-8: last-good Company Holidays ranges (sheet-read failure fallback)
    EXCEPTION_DAYS_SHEET_COPY: 'engine',     // last-good Exception Days list (sheet-read failure fallback, #81)
    DQE_SILENCE_WATCH_LAST: 'engine', DQE_SILENCE_WATCH_LAST_RESULT: 'engine',
    DQE_SILENCE_STREAKS: 'engine', DQE_SILENCE_RECHECK: 'engine',   // SIG-5
    ESC_REVIEW_PING_WATERMARK: 'engine',
    INGEST_WATCHDOG_LAST: 'engine', INGEST_WATCHDOG_LAST_RESULT: 'engine',
    INGEST_WATCHDOG_ALERTED: 'engine',
    LOGIN_NOTIFY_SEEN: 'engine',
    AGENT_WELCOME_PENDING: 'engine',   // G3: staged agent addresses owed a welcome
    NEON_BACKUP_LAST: 'engine', NEON_BACKUP_LAST_RESULT: 'engine',
    NEON_BACKUP_FOLDER_ID: 'engine',
    NEON_BACKUP_SS_ID: 'engine',        // Sheets fallback workbook (Drive-permission block)
    NEON_BACKUP_SS_ARCHIVE: 'engine',   // RO-1: full backup workbooks, newest first (read-only layers)
    NEON_BACKUP_SCRUB_PENDING: 'engine',   // ESC-D8: deleted escalation ids still in the backups
    NEON_COVERAGE_LAST: 'engine', NEON_COVERAGE_LAST_RESULT: 'engine',
    SHEET_COVERAGE_LAST: 'engine', SHEET_COVERAGE_LAST_RESULT: 'engine',
    NEON_EGRESS_MTD: 'engine', NEON_READ_LAST_ERROR: 'engine', NEON_PERCALL_READ_FAILS: 'engine',
    NEON_KEEPWARM_LAST: 'engine', NEON_KEEPWARM_LAST_RESULT: 'engine',
    NEON_RETENTION_LAST: 'engine', NEON_RETENTION_LAST_RESULT: 'engine',
    PIPELINE_WATCH_LAST: 'engine', PIPELINE_WATCH_LAST_RESULT: 'engine',
    PIPELINE_WATCH_LAST_TS: 'engine',
    PIPELINE_WATCH_BACKUP_MARK: 'engine', PIPELINE_WATCH_READBACK_MARK: 'engine',
    PIPELINE_WATCH_SEEN: 'engine',   // EN-6: emailed failure keys inside the lookback
    TRIGGER_INSTALLERS: 'engine',    // EN-1: who installed each editor-run engine's trigger
    QUEUE_REPORT_LAST_SENT: 'engine', QUEUE_REPORT_LAST_MISSED: 'engine',
    QUEUE_REPORT_FAIL_NOTIFIED: 'engine',   // EN-3: last emailed failure signature (once/day)
    QUEUE_REPORT_LAST_RESULT: 'engine',
    QUEUE_REPORT_LAST: 'engine', QUEUE_REPORT_STARTED: 'engine',   // ENG-5
    QUEUE_REPORT_SENDING: 'engine',   // S2B-8: the in-flight send claim
    SMOKE_LAST: 'engine', SMOKE_LAST_RESULT: 'engine',
    // tool — editor-run diagnostic inputs (self-cleared after a clean run)
    DQE_PARITY_FROM: 'tool', DQE_PARITY_TO: 'tool',
    DQE_BEFORE_AFTER_FROM: 'tool', DQE_BEFORE_AFTER_TO: 'tool',   // FO-261-15: runDqeBeforeAfterReport (kept, not self-cleared)
    DIRECT_BEFORE_AFTER_FROM: 'tool', DIRECT_BEFORE_AFTER_TO: 'tool',   // FO-261-16: runDirectBeforeAfterReport (kept, not self-cleared)
    QCD_PARITY_FROM: 'tool', QCD_PARITY_TO: 'tool',
    INBOUND_QCD_PARITY_FROM: 'tool', INBOUND_QCD_PARITY_TO: 'tool',
    INBOUND_QCD_PARITY_DEPT: 'tool',
    OUTBOUND_VETTING_FROM: 'tool', OUTBOUND_VETTING_TO: 'tool',
    OUTBOUND_VETTING_DEPT: 'tool', OUTBOUND_VETTING_SAMPLE: 'tool',
    DIRECT_VETTING_FROM: 'tool', DIRECT_VETTING_TO: 'tool',                  // DRL-1: runDirectVettingCheck's window (self-clearing)
    DIRECT_NUMBERS_FROM: 'tool', DIRECT_NUMBERS_TO: 'tool',                  // DLN-1: probeDirectLineNumbers' window
    DIRECT_VETTING_DEPT: 'tool', DIRECT_VETTING_SAMPLE: 'tool',
    OUTBOUND_PROBE_FROM: 'tool', OUTBOUND_PROBE_TO: 'tool',
    OUTBOUND_MIX_AGENTS: 'tool',   // probeOutboundCallMix: which agents (unset = the top diallers)
    OUTBOUND_SOURCE_FROM: 'tool', OUTBOUND_SOURCE_TO: 'tool',   // Batch C: probeOutboundSourceAgreement window
    OUTBOUND_REVIEW_N: 'tool',
    OB_REVIEW_SS_ID: 'engine',          // #71: self-populating review workbook id
    OB_REVIEW_RECORDING_URL: 'operator',  // #71: recording search-url template
    OV_PROBE_FROM: 'tool', OV_PROBE_TO: 'tool',
    QUEUE_SPLIT_AUDIT_DATE: 'tool',
  }),
  // Dynamic key families (composed at runtime): matched by prefix, after the
  // exact map. ESC_SNAPSHOT_ covers the numbered chunks AND _META.
  prefix: Object.freeze({
    ESC_SNAPSHOT_: 'engine',
    DIGEST_RUN_MARKER_: 'engine',
    DIGEST_LAST_RESULT_: 'engine',
    DIGEST_LAST_: 'engine', DIGEST_STARTED_: 'engine',   // ENG-5
    DIGEST_LOCK_RETRY_: 'engine', DIGEST_FAILED_: 'engine',   // SF-1
  }),
});

/** Registry lookup: 'operator' | 'engine' | 'tool', or null = unrecognized. */
function propRegistryGroup_(key) {
  key = String(key || '');
  if (PROP_REGISTRY_.exact[key]) return PROP_REGISTRY_.exact[key];
  for (var p in PROP_REGISTRY_.prefix) {
    if (key.lastIndexOf(p, 0) === 0) return PROP_REGISTRY_.prefix[p];
  }
  return null;
}
