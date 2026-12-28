/**
 * Low Answer Rate Alerts - admin-driven dept threshold alerts.
 *
 * Migration of the legacy DQE Report's checkLowAnswerRate.js +
 * sendManualAlert.js, redesigned to fit the new dashboard's
 * data model:
 *
 *   - Thresholds and extra recipients live in a sheet ("Alert
 *     Config") so admins can adjust without code edits. Created
 *     by setup() if missing.
 *   - Recipients per dept resolved from Access Control (the
 *     dept's manager) UNION Extra Recipients column (manual
 *     additions); admin emails always cc'd for visibility.
 *   - Data source is DQE Historical Data, not a separate dept-
 *     summary sheet. Per-dept answer-rate computed live by
 *     rolling up the dept's roster agents for the chosen date.
 *   - All sends are admin-gated; google.script.run callables
 *     check user.role === 'admin' independently of the client.
 *   - A daily time-driven trigger (runDailyAlerts_) can be
 *     installed via installAlertTrigger_; runs the previous
 *     BUSINESS day's check at 8am (Monday assesses Friday),
 *     skipping weekend runs.
 *   - Every per-dept outcome of every run is logged to the "Alert
 *     Log" sheet -- including previews. Preview rows are marked by
 *     a "preview:" prefix on the Triggered By column and use the
 *     `would-send` status (vs the real-run `sent`).
 *
 * Public entries (callable via google.script.run, all admin-
 * only at the server boundary):
 *   getAlertsInit() -> {
 *     config: [{ department, threshold, extraRecipients[], active, notes }],
 *     drift: { <dept>: { fired, total, meanRate, severity } },   // E10 chips
 *     departments: string[],   // the dept PICKER's list = getAllDepartments_(),
 *                              // i.e. exactly what saveAlertConfigRow accepts
 *     log: [{ timestamp, department, dateChecked, threshold,
 *             answerRate, triggered, recipients, notes }],
 *     trigger: { installed, hour? },
 *     pipelineHealth: [...],   // recent rows for the modal's health panel
 *     neonMirror: {...}|null,  // F2 sheet-vs-Neon divergence, best-effort
 *     neonRead: {...}|null,    // F3 read-back failure signal, best-effort
 *     answerTargets: {...}|null,   // R23 standards editor, best-effort
 *     spreadsheetUrl: string,
 *     defaultDate: 'yyyy-MM-dd' -- the previous BUSINESS day (O-8), NOT
 *                 calendar yesterday, which opened every Monday on Sunday
 *   }
 *   previewAlerts({ date }) -> [{ ...same shape as sendAlerts return }]
 *   sendAlerts({ date }) -> [{ department, status, answerRate,
 *                              threshold, recipients, notes }]
 *   saveAlertConfigRow(req)   -> { saved: true,   ...the re-read section }
 *   removeAlertConfigRow(req) -> { removed: <n>,  ...the re-read section }
 *     Both append `config` / `drift` / `departments` so the client
 *     re-renders THAT SECTION instead of re-running the whole modal init;
 *     `sectionStale: true` (and no section) means the write landed but the
 *     re-read failed, so the client falls back to a full reload.
 *   installAlertTrigger() -> { installed: true, hour }
 *   uninstallAlertTrigger() -> { installed: false }
 */

const ALERT_LOW_AGENT_THRESHOLD = 50;   // pct under which an agent gets called out in the body
const ALERT_DEFAULT_HOUR        = 8;    // 8 AM trigger hour
// E10 threshold-drift surface. Reads the most-recent
// daily-trigger entries per dept from the Alert Log to flag
// thresholds that have drifted away from the dept's actual
// performance. CHRONIC = the threshold is too strict (alerts fire
// nearly every day -> noise / fatigue); LENIENT = the threshold is
// too loose (alerts never fire and the dept averages far above
// it -> useless config). Per-dept window: last
// DRIFT_LOOKBACK_ENTRIES daily-trigger entries (skips weekends +
// holidays naturally since those don't get trigger rows). Render
// is admin-only (rides on the existing Alerts modal gating).
const DRIFT_LOOKBACK_ENTRIES   = 30;
const DRIFT_MIN_TOTAL_TO_ASSESS = 10;   // <10 entries = "—"; not enough signal
const DRIFT_CHRONIC_FIRE_RATIO = 0.80;  // fired/total >= 80% -> chronic
const DRIFT_LENIENT_HEADROOM_PTS = 10;  // mean rate >= threshold + 10pts AND fired=0 -> lenient
const DRIFT_LOG_SCAN_CAP       = 2000;  // max Alert Log rows we'll read to bucket the lookback

/**
 * The Alerts modal's CONFIG SECTION payload -- the rows, their drift chips and
 * the dept picker list. Shared by `getAlertsInit` and by the two config write
 * paths, which return it so a save can re-render THAT SECTION instead of
 * making the client re-run the whole modal init (five more RPCs, a blanked
 * modal, and every unrelated section reloading to show one changed row).
 *
 * Both enrichments are best-effort and independent: a roster read failure
 * costs the unknown-dept flags and the picker list, an Alert Log failure costs
 * the drift chips, and neither can take down the section.
 */
function alertConfigSection_() {
  const config = readAlertConfig_();
  // O-3: flag config rows whose Department matches no DO NOT EDIT! header
  // (typo, or a header renamed after the row was saved). Such a dept reads
  // an empty roster -> rung 0 -> perpetual plausible-looking `no-data`, so
  // it is silently never monitored. Best-effort (a roster read failure just
  // skips the flag); the modal renders a "⚠ unknown dept" chip and
  // runAlertsCore_ logs an `error` outcome per run.
  let departments = [];
  try {
    departments = getAllDepartments_() || [];
    const knownDepts = {};
    departments.forEach(function (d) { knownDepts[d] = true; });
    if (Object.keys(knownDepts).length) {
      config.forEach(function (c) {
        if (c.department && !knownDepts[c.department]) c.unknownDept = true;
      });
    }
  } catch (e) {
    Logger.log('alertConfigSection_: dept validation skipped: %s', e);
  }
  let drift = {};
  try {
    drift = computeThresholdDrift_(config, DRIFT_LOOKBACK_ENTRIES);
  } catch (e) {
    Logger.log('computeThresholdDrift_ failed: %s', e);
  }
  // Step 5a: the manager layer (Notifications.gs) rides the section, so a
  // save re-renders each rule with its manager value. Best-effort.
  let managerLayer = null;
  try {
    if (typeof notifyRulesFor_ === 'function') {
      managerLayer = notifyRulesFor_(resolveUser_(Session.getActiveUser().getEmail()));
    }
  } catch (e) {
    Logger.log('alertConfigSection_: manager layer skipped: %s', e);
  }
  // Step 5c: the admin-only alert reasons (AlertReasons.gs). Best-effort.
  let reasonRules = null;
  try { if (typeof readAlertReasonRules_ === 'function') reasonRules = readAlertReasonRules_(); }
  catch (e) { Logger.log('alertConfigSection_: reason rules skipped: %s', e); }
  return { config: config, drift: drift, departments: departments, managerLayer: managerLayer, reasonRules: reasonRules };
}

function getAlertsInit() {
  assertAdmin_();
  // Pull config first so the drift helper can be keyed by the same
  // dept list + thresholds. Drift is best-effort -- a failure (e.g.
  // Alert Log sheet missing) returns an empty map and the modal
  // table simply renders no drift column data; the rest of the
  // payload is unaffected.
  const section = alertConfigSection_();
  const config = section.config;
  const drift = section.drift;
  // F2 divergence detector: sheet-vs-Neon DQE max-date comparison. Best-effort
  // -- null on any failure (computeNeonMirrorHealth_ already swallows its own
  // errors and returns a status object; the try/catch here is belt-and-
  // suspenders so a Neon hiccup never breaks the Alerts modal). The client
  // hides the line when Neon isn't configured on this project.
  let neonMirror = null;
  try {
    neonMirror = computeNeonMirrorHealth_();
  } catch (e) {
    Logger.log('computeNeonMirrorHealth_ failed: %s', e);
  }
  // F3: Neon READ-back failure signal (NEON_READ_LAST_ERROR). Best-effort --
  // null on any failure; the client hides the line in the healthy/sheet case.
  let neonRead = null;
  try {
    neonRead = computeNeonReadHealth_();
  } catch (e) {
    Logger.log('computeNeonReadHealth_ failed: %s', e);
  }
  // Admin-tunable answer-rate standards (ANSWER_TARGETS Script Property,
  // Config.gs registry). Best-effort: a parse failure just renders the
  // section with seed defaults.
  let answerTargets = null;
  try {
    answerTargets = {
      effective: getAnswerTargets_(),
      surfaces: ANSWER_TARGET_SURFACES,
      seedDefault: ANSWER_TARGET_DEFAULT,
      // R23: the full standards bundle (per-dept answer overrides + transfer
      // tiers + the read-only abandon standard) for the Standards editor.
      standards: getStandardsBundle_(),
      seedBand: ANSWER_AMBER_BAND_DEFAULT,
      deptTargetsRaw: PropertiesService.getScriptProperties().getProperty('DEPT_ANSWER_TARGETS') || '',
      deptSeed: DEPT_ANSWER_TARGET_SEED,
    };
  } catch (e) {
    Logger.log('getAlertsInit answerTargets failed: %s', e);
  }
  return {
    config: config,
    drift: drift,
    // The dept PICKER's list. Shipped by the server rather than read from the
    // client USER envelope, because `saveAlertConfigRow` validates the typed
    // dept against `getAllDepartments_()` -- so the picker must offer exactly
    // that list or it can present a choice the save then rejects (and, when
    // the envelope arrives empty, no choice at all).
    departments: section.departments,
    managerLayer: section.managerLayer,   // Step 5a
    reasonRules: section.reasonRules,     // Step 5c
    log: readAlertLog_(20),
    trigger: getAlertTriggerStatus_(),
    pipelineHealth: readPipelineHealth_(20),
    neonMirror: neonMirror,
    neonRead: neonRead,
    answerTargets: answerTargets,
    spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/' + getSpreadsheetId_() + '/edit',
    // O-8: default to the previous BUSINESS day (what the daily trigger
    // actually assesses, INV-33) -- calendar yesterday made every Monday
    // open on Sunday, a guaranteed all-`no-data` preview that read like a
    // broken pipeline.
    defaultDate: prevBusinessDayIso_(new Date()),
  };
}

/**
 * Saves the admin-tunable answer-rate standards (ANSWER_TARGETS Script
 * Property). Config write path per INV-01: assertAdmin_ + loud validation
 * (answerTargetsPropertyString_ throws on a non-numeric / out-of-range
 * value) + LockService + a Logger.log audit line. req = {global, direct,
 * inbound} -- blank/absent unsets that surface (global then falls back to
 * the seed default). An all-blank save deletes the property entirely.
 * Display-layer only: no cache bump needed; viewers pick the change up on
 * their next page load, emails at their next send.
 */
function saveAnswerTargets(req) {
  assertAdmin_();
  req = req || {};
  // Canonicalize (loud) BEFORE taking the lock: nothing is written if any
  // section fails validation, so a save is all-or-nothing.
  const propStr = answerTargetsPropertyString_(req);
  // R23: `deptTargets` (raw `Dept=target/band` text) + `transfer` ride in the
  // same save. `undefined` = the caller didn't include the section (leave the
  // stored property untouched); '' / all-blank = clear it to seed defaults.
  const deptStr = req.deptTargets === undefined ? undefined
    : deptAnswerTargetsPropertyString_(req.deptTargets);
  const transferStr = req.transfer === undefined ? undefined
    : transferTiersPropertyString_(req.transfer);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Busy — please retry.');
  try {
    const props = PropertiesService.getScriptProperties();
    if (propStr) props.setProperty('ANSWER_TARGETS', propStr);
    else props.deleteProperty('ANSWER_TARGETS');
    if (deptStr !== undefined) {
      if (deptStr) props.setProperty('DEPT_ANSWER_TARGETS', deptStr);
      else props.deleteProperty('DEPT_ANSWER_TARGETS');
    }
    if (transferStr !== undefined) {
      if (transferStr) props.setProperty('TRANSFER_TIERS', transferStr);
      else props.deleteProperty('TRANSFER_TIERS');
    }
    ANSWER_TARGETS_MEMO_ = null;        // this execution serves the fresh values
    DEPT_ANSWER_TARGETS_MEMO_ = null;
    TRANSFER_TIERS_MEMO_ = null;
    Logger.log('Standards saved by %s: ANSWER_TARGETS=%s DEPT_ANSWER_TARGETS=%s TRANSFER_TIERS=%s',
      Session.getActiveUser().getEmail(), propStr || '(cleared)',
      deptStr === undefined ? '(untouched)' : (deptStr || '(cleared)'),
      transferStr === undefined ? '(untouched)' : (transferStr || '(cleared)'));
  } finally {
    lock.releaseLock();
  }
  // H2: republish the resolved standards for external readers (team-tools
  // tints the same rate against this sheet). Best-effort -- the property
  // save above already succeeded; a failed publish is returned, not thrown,
  // and the Health page's dashboard-standards row flags the drift.
  const published = publishDashboardStandards_();
  return { effective: getAnswerTargets_(), raw: propStr, standards: getStandardsBundle_(), published: published };
}

/**
 * Reads the Pipeline Health sheet, newest-first, up to maxRows
 * entries. Safe no-op if the sheet is missing (returns []).
 * Admin-only: only called from getAlertsInit which asserts admin.
 */
function readPipelineHealth_(maxRows) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.PIPELINE_HEALTH);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const startRow = Math.max(2, lastRow - maxRows + 1);
  const rows = sheet.getRange(startRow, 1, lastRow - startRow + 1,
                              PIPELINE_HEALTH_HEADERS.length).getValues();
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    out.push({
      timestamp: r[0] instanceof Date
        ? Utilities.formatDate(r[0], TZ, 'yyyy-MM-dd HH:mm')
        : String(r[0] || ''),
      step:        String(r[1] || ''),
      status:      String(r[2] || ''),
      rows:        r[3] === '' || r[3] == null ? null : r[3],
      durationMs:  r[4] === '' || r[4] == null ? null : r[4],
      notes:       pipelineNoteForDisplay_(String(r[5] || '')),
    });
  }
  return out;
}

/**
 * PURE (DCA-7). A Direct build's note can END with the machine-read list of
 * people on unrostered extensions (`| unrostered=[[...], ...]`, up to ~120
 * entries). Nothing that reads THROUGH readPipelineHealth_ parses it
 * (OrphanFix.gs reads the sheet itself), so for display it becomes a count.
 */
function pipelineNoteForDisplay_(notes) {
  const at = notes.lastIndexOf('| unrostered=[');
  if (at === -1) return notes;
  let n = null;
  try {
    const list = JSON.parse(notes.slice(at + '| unrostered='.length));
    if (Array.isArray(list)) n = list.filter(function (x) { return Array.isArray(x) && x[1]; }).length;
  } catch (e) { n = null; }
  return notes.slice(0, at) + '| unrostered: ' + (n == null ? 'a list' : n + (n === 1 ? ' name' : ' names'))
    + ' (Admin → Outlier Fix)';
}

/**
 * G2 (cycle 261 E3): the "re-send a missed email" console's read. Admin-only,
 * READ-ONLY: per send engine, its last recorded outcome and what a re-send
 * would do. The sends themselves are the existing verbs -- resendDigests
 * (Digest.gs), sendAlerts (below), sendQcdAllDeptToSubscribers
 * (QueueReportEmail.gs) -- each with its own claim / marker rules.
 */
function getSendRecoveryInit() {
  assertAdmin_();
  const props = PropertiesService.getScriptProperties();
  const now = new Date();
  const get = function (k) { try { return props.getProperty(k) || ''; } catch (e) { return ''; } };
  let cfg = [];
  try { cfg = (typeof readDigestConfig_ === 'function') ? (readDigestConfig_() || []) : []; } catch (eC) { cfg = []; }
  const digests = ['daily', 'weekly', 'monthly'].map(function (c) {
    let w = null;
    try { w = (typeof digestWindowFor_ === 'function') ? digestWindowFor_(c, now) : null; } catch (eW) { w = null; }
    let failed = null;
    try { failed = JSON.parse(get('DIGEST_FAILED_' + c) || 'null'); } catch (eF) { failed = null; }
    const subs = {};
    cfg.forEach(function (e) {
      if (e.active && e.cadence === c && !e.duplicateRow) subs[String(e.email).trim().toLowerCase()] = true;
    });
    return {
      cadence: c, window: w,
      claimed: !!(w && get('DIGEST_RUN_MARKER_' + c) === w.toIso),
      failedEmails: (failed && w && failed.toIso === w.toIso && Array.isArray(failed.emails)) ? failed.emails : [],
      last: get('DIGEST_LAST_' + c), lastResult: get('DIGEST_LAST_RESULT_' + c),
      subscribers: Object.keys(subs).sort(),
    };
  });
  let target = '';
  try { target = (typeof prevBusinessDayIso_ === 'function') ? prevBusinessDayIso_(now) : ''; } catch (eT) { target = ''; }
  return {
    digests: digests,
    alerts: { last: get('ALERTS_LAST'), lastResult: get('ALERTS_LAST_RESULT'),
              assessedThrough: get('ALERTS_RUN_MARKER'), suggestedDate: target },
    queueReport: { last: get('QUEUE_REPORT_LAST'), lastResult: get('QUEUE_REPORT_LAST_RESULT'),
                   lastSent: get('QUEUE_REPORT_LAST_SENT'), suggestedDate: target },
  };
}

function previewAlerts(req) {
  assertAdmin_();
  const dateIso = String((req && req.date) || '').trim();
  if (!isIsoDate_(dateIso)) throw new Error('date must be YYYY-MM-DD');
  return runAlertsCore_(dateIso, /*dryRun=*/true, /*triggeredBy=*/Session.getActiveUser().getEmail());
}

function sendAlerts(req) {
  assertAdmin_();
  const dateIso = String((req && req.date) || '').trim();
  if (!isIsoDate_(dateIso)) throw new Error('date must be YYYY-MM-DD');
  // EN-2: a double-click (or a send racing the 8 AM trigger for the same date)
  // is refused by the date claim, not by holding the script lock for the run.
  // A deliberate SEQUENTIAL re-send of an already-assessed date stays allowed
  // (admins force-send after a holiday) -- `manual` skips the 'done' refusal.
  const props = PropertiesService.getScriptProperties();
  const claim = alertsClaimRun_(props, dateIso, { manual: true });
  if (!claim.ok) {
    throw new Error(claim.reason === 'busy'
      ? 'The script is busy with another write — please retry in a moment.'
      : 'Another alert run is already in progress — please retry in a moment.');
  }
  try {
    const results = runAlertsCore_(dateIso, /*dryRun=*/false, /*triggeredBy=*/Session.getActiveUser().getEmail());
    // EN-5 (broad-scan 2026-10-01): a manual send never set ALERTS_RUN_MARKER,
    // so sending yesterday's alerts at 7:45 let the 8 AM trigger send every
    // below-threshold manager the SAME alert again. Mark the date assessed --
    // only ever FORWARD, so a back-dated re-send can't re-open a newer day --
    // and record the outcome the trigger will now not write.
    if (alertsAdvanceMarker_(props, dateIso)) recordAlertsOutcome_(alertsOutcomeString_(dateIso, results || []));
    return results;
  } finally {
    alertsReleaseRun_(props);
  }
}

function installAlertTrigger() {
  assertAdmin_();
  installAlertTrigger_();
  return logStatusReturn_(getAlertTriggerStatus_());
}

function uninstallAlertTrigger() {
  assertAdmin_();
  uninstallAlertTrigger_();
  return logStatusReturn_(getAlertTriggerStatus_());
}

/**
 * Time-driven trigger entry point. Underscore suffix blocks
 * google.script.run from reaching it; the daily trigger calls it
 * by name, which is allowed by Apps Script even for underscore-
 * suffixed functions.
 *
 * INV-33 (DOC-7: this docstring predated the holiday layer). The gate
 * is alertsGatedAttempt_: a RUN on a weekend or a company holiday
 * (the `Company Holidays` sheet, the COMPANY_HOLIDAYS property its
 * fallback) is skipped, and a run that goes ahead assesses the
 * previous BUSINESS day -- Monday's run assesses Friday. Per-dept
 * Alert Config `Skip Dates` (E8) are checked on top, logging
 * `skipped` with a "Skip date match" note. All of it is TRIGGER-ONLY:
 * manual sends and previews from the UI bypass it, so an admin can
 * still force a post-holiday catch-up.
 */
function runDailyAlerts_() { alertsGatedAttempt_(new Date(), 'trigger'); }

/** ENG-3: the one-shot readiness retry the gate schedules. */
function runDailyAlertsRetry_() {
  alertsClearRetryTriggers_();
  alertsGatedAttempt_(new Date(), 'retry');
}

// ENG-3 (broad-scan 2026-09-23): the daily alerts had NO readiness gate. The
// 8 AM trigger assessed the previous business day at that minute, and when
// the morning import / DQE build had not landed yet every department read 0
// rung calls -> `no-data`, no retry, and an `ok` outcome on the Health page.
// The digest had the same shape and got R31's gate; alerts now reuse it: the
// assessed day's DQE data must EXIST on the read source, else the run defers
// (one-shot retry +ALERTS_RETRY_MINUTES_) until ALERTS_CUTOFF_HOUR_, then
// runs anyway and records a LATE outcome. ALERTS_RUN_MARKER stops a retry --
// or a second trigger -- from re-alerting a day already assessed.
var ALERTS_CUTOFF_HOUR_ = 12;       // noon script-TZ: assess regardless (LATE outcome)
var ALERTS_RETRY_MINUTES_ = 60;
var ALERTS_RETRY_HANDLER_ = 'runDailyAlertsRetry_';

/**
 * ENG-3. One gated attempt, trigger or retry. Never throws to the runner.
 * Returns { decision } for tests: 'skip-weekend' | 'skip-holiday' | 'done' |
 * 'defer' | 'run' | 'run-late'.
 */
function alertsGatedAttempt_(now, source) {
  const tz = TZ;
  // F-6 class: skip when TODAY is Sat/Sun -- INV-33's documented contract
  // (no weekend alert emails). The old check tested the DATA date's dow,
  // which FIRED Friday's alerts on SATURDAY morning and skipped Monday
  // entirely. The assessed date is the previous BUSINESS day, so Monday's
  // run assesses Friday (mirrors the F-6 digest fix).
  const dowToday = now.getDay();   // 0 = Sun, 6 = Sat
  if (dowToday === 0 || dowToday === 6) {
    Logger.log('runDailyAlerts_: weekend run -- skipping.');
    return { decision: 'skip-weekend' };
  }
  // S5: a company holiday (COMPANY_HOLIDAYS Script Property) is a
  // non-working day too -- nobody is in to act on the alert, and the
  // assessed data day is walked back past holidays regardless. Same
  // TRIGGER-ONLY semantics as the weekend skip: manual sends + previews
  // are unaffected, so an admin can still force a post-holiday catch-up.
  const todayIso = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  if (isCompanyHoliday_(todayIso)) {
    Logger.log('runDailyAlerts_: company holiday (' + todayIso + ') -- skipping.');
    return { decision: 'skip-holiday' };
  }
  // Previous BUSINESS day, skipping weekends AND company holidays (S5;
  // shared walker in Util.gs -- with no holidays configured this is exactly
  // the F-6 behavior: Mon -> Fri, else yesterday).
  const dateIso = prevBusinessDayIso_(now);
  const props = PropertiesService.getScriptProperties();
  let alreadyRun = false;
  try { alreadyRun = props.getProperty('ALERTS_RUN_MARKER') === dateIso; } catch (pe) { /* treat as not run */ }
  // digestLatestDqeIso_ (Digest.gs) is the trigger-safe latest DQE date on the
  // active read source; '' = unknown, which counts as NOT fresh. Absent the
  // helper (a selective test load) the gate is open -- the pre-ENG-3 behaviour.
  const latest = (typeof digestLatestDqeIso_ === 'function') ? digestLatestDqeIso_() : null;
  const fresh = latest === null || (!!latest && latest >= dateIso);
  const hour = Number(Utilities.formatDate(now, tz, 'H')) || 0;
  const decision = (typeof digestDailyDecision_ === 'function')
    ? digestDailyDecision_(hour, fresh, alreadyRun, ALERTS_CUTOFF_HOUR_)
    : (alreadyRun ? 'done' : 'send');
  Logger.log('alertsGatedAttempt_(%s): assessing %s latestDqe=%s hour=%s -> %s',
    source, dateIso, latest == null ? '(no gate)' : (latest || '(none)'), hour, decision);
  if (decision === 'done') { alertsClearRetryTriggers_(); return { decision: 'done' }; }
  if (decision === 'defer') {
    if (alertsScheduleRetry_()) {
      recordAlertsOutcome_('DEFERRED ' + dateIso + ': DQE data is through ' + (latest || '(none)')
        + ' at ' + Utilities.formatDate(now, tz, 'HH:mm') + ' -- the import has not landed yet; retrying in '
        + ALERTS_RETRY_MINUTES_ + ' min (assesses regardless at ' + ALERTS_CUTOFF_HOUR_ + ':00). At ' + now);
      return { decision: 'defer', latest: latest };
    }
    // Could not schedule a retry (scope / trigger quota): deferring would lose
    // the run, so assess now and let the LATE outcome say why.
    Logger.log('alertsGatedAttempt_: retry could not be scheduled -- assessing now.');
  }
  const late = !fresh;
  // ENG-4 (broad-scan 2026-09-23, Batch 8, re-scoped after ENG-3): triggers
  // belong to the admin who installed them, so a second admin installing from
  // the editor runs a SECOND daily trigger. ENG-3's ALERTS_RUN_MARKER is read
  // above and written only after the run, so two triggers firing together
  // both saw "not run" and both alerted. Claim the date under the script lock
  // first; a concurrent run stands down.
  const claim = alertsClaimRun_(props, dateIso);
  if (!claim.ok) {
    Logger.log('alertsGatedAttempt_(%s): %s not assessed (%s) -- another run owns the date.', source, dateIso, claim.reason);
    // A BUSY lock is not another alerts run -- some other admin write held it.
    // Standing down there without a retry would lose the day, so reschedule
    // exactly as a data deferral does.
    if (claim.reason === 'busy') {
      const retried = alertsScheduleRetry_();
      recordAlertsOutcome_((retried ? 'DEFERRED ' : 'FAILED-LOCK ') + dateIso
        + ': the script lock was busy (another admin write)' + (retried
          ? '; retrying in ' + ALERTS_RETRY_MINUTES_ + ' min.'
          : ' and a retry could not be scheduled -- send by hand from the Alerts modal.') + ' At ' + now);
      return { decision: retried ? 'defer' : 'error' };
    }
    return { decision: claim.reason === 'done' ? 'done' : 'in-flight' };
  }
  try {
    // Batch 4 follow-on (the ENG-5 pattern): stamp the assessment's START. The
    // outcome is recorded only after every dept; a run killed at the execution
    // ceiling records nothing (a kill skips the catch below too), so the Health
    // row compares this stamp to ALERTS_LAST and reads INTERRUPTED.
    try { props.setProperty('ALERTS_STARTED', new Date().toISOString()); } catch (se) { /* best-effort */ }
    try {
      const lateOpts = late ? { lateLatest: latest || '(none)' } : null;
      const results = runAlertsCore_(dateIso, /*dryRun=*/false, /*triggeredBy=*/'daily-trigger', {
        // RUN-4: mark the date and record the department outcome BEFORE the
        // alert reasons run. The interim record leads INCONCLUSIVE when it
        // would otherwise read ok, and only while reason rules exist; the
        // final record below replaces it.
        afterDepts: function (soFar) {
          try { props.setProperty('ALERTS_RUN_MARKER', dateIso); } catch (me0) { /* best-effort */ }
          var hasReasons = false;
          try { hasReasons = typeof readAlertReasonRules_ === 'function' && Object.keys(readAlertReasonRules_() || {}).length > 0; }
          catch (re) { hasReasons = false; }
          if (!hasReasons) return;
          var o = {};
          if (lateOpts) o.lateLatest = lateOpts.lateLatest;
          o.reasonsPending = true;
          recordAlertsOutcome_(alertsOutcomeString_(dateIso, soFar, o));
        },
      }) || [];
      try { props.setProperty('ALERTS_RUN_MARKER', dateIso); } catch (me) { /* best-effort */ }
      // O-5 (broad-scan 2026-09-17): the alerts engine is REQUIRED yet had no
      // outcome on the Health page (its outcomes lived only in the Alert Log +
      // the failure email). Record an OPS-8 prefix-coded outcome: ok only when
      // no department errored; a per-dept error leads FAILED-PARTIAL so the
      // classifier paints it amber.
      const finalOpts = {};
      if (lateOpts) finalOpts.lateLatest = lateOpts.lateLatest;
      if (alertConfigFellBack_()) finalOpts.configFellBack = true;   // RUN-10
      recordAlertsOutcome_(alertsOutcomeString_(dateIso, results, finalOpts));
      if (results.logFailures && results.logFailures.length) alertsNotifyLogFailures_(dateIso, results);   // ENG-7
      alertsNotifyDeptErrors_(dateIso, results);   // SF-5
      alertsClearRetryTriggers_();
      return { decision: late ? 'run-late' : 'run' };
    } catch (e) {
      Logger.log('runDailyAlerts_ failed: %s', e);
      recordAlertsOutcome_('FAILED (threw): ' + (e && e.message ? e.message : String(e)) + ' -- assessing ' + dateIso);
      // Surface to admins via email so a silent trigger failure
      // doesn't go unnoticed.
      var alreadySent = (e && Array.isArray(e.alertsSent)) ? e.alertsSent : [];   // ENG-7
      try {
        sendAppEmail_({
          to: getAdminEmails_().join(','),
          subject: '[Dashboard] Daily alert trigger failed',
          notice: {
            tone: 'bad', kicker: 'Admin notice · Daily alerts', title: 'Daily alert trigger failed',
            subtitle: 'Assessing ' + dateIso,
            tiles: [{ label: 'Date assessed', value: dateIso }, { label: 'Handler', value: 'runDailyAlerts_' },
                    alreadySent.length
                      ? { label: 'Alerts sent', value: String(alreadySent.length), sub: 'before it stopped', tone: 'warn' }
                      : { label: 'Alerts sent', value: 'none', sub: 'this run', tone: 'bad' }],
            callout: { kicker: 'Error', html: appEsc_(e && e.message ? e.message : String(e)), tone: 'warn' },
            stepsTitle: 'What to check',
            steps: [{ head: 'Alert Log.', body: 'The Alerts modal shows the last runs; an <em>error</em> row names the dept it died on.' },
                    { head: 'Execution log.', body: 'Apps Script → Executions → runDailyAlerts_ for the full trace.' },
                    // ENG-7: a manual Send re-assesses EVERY dept, so name the ones already emailed.
                    { head: 'Re-send by hand.', body: alreadySent.length
                        ? ('Already emailed before the stop: <strong>' + appEsc_(alreadySent.join(', ')) + '</strong>. '
                          + 'Alerts modal → Send for ' + appEsc_(dateIso) + ' re-assesses every dept and WOULD email those again -- '
                          + 'Preview first and decide whether a repeat is acceptable.')
                        : ('Alerts modal → Send for ' + appEsc_(dateIso) + ' once the cause is fixed; the trigger re-runs tomorrow regardless.') }],
            mono: { title: 'Stack', text: (e && e.stack) ? e.stack : '(no stack)' },
            ctaUrl: appDashUrl_('#/admin/alerts'), ctaLabel: 'Open Alerts',
            footerHtml: 'Sent by the daily alerts trigger when it throws before assessing any department. Operator State #8.',
          },
          body: 'runDailyAlerts_ threw: ' + (e && e.message ? e.message : String(e))
              + '\nDate: ' + dateIso
              + (alreadySent.length ? '\nAlready emailed before the stop (a manual Send would repeat them): ' + alreadySent.join(', ') : '')
              + '\nStack: ' + (e && e.stack ? e.stack : '(no stack)'),
        });
      } catch (e2) { /* best-effort */ }
    }
    alertsClearRetryTriggers_();
    return { decision: 'error' };
  } finally {
    alertsReleaseRun_(props);   // ENG-4
  }
}

// ENG-4: the in-flight claim ("<iso>|<ms>"), checked and set under the script
// lock together with a re-read of ALERTS_RUN_MARKER. The lock covers only the
// check-and-claim, never the per-dept run. A claim older than
// ALERTS_CLAIM_STALE_MS_ is a killed run's leftover and is ignored.
var ALERTS_CLAIM_STALE_MS_ = 20 * 60000;
function alertsClaimRun_(props, dateIso, opts) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, reason: 'busy' };
  try {
    // EN-2: a MANUAL send may re-send an assessed date on purpose; only a run
    // in flight for the same date refuses it.
    if (!(opts && opts.manual) && (props.getProperty('ALERTS_RUN_MARKER') || '') === dateIso) {
      return { ok: false, reason: 'done' };
    }
    var cur = String(props.getProperty('ALERTS_RUN_CLAIM') || '').split('|');
    if (cur[0] === dateIso && (Date.now() - Number(cur[1] || 0)) < ALERTS_CLAIM_STALE_MS_) {
      return { ok: false, reason: 'in-flight' };
    }
    props.setProperty('ALERTS_RUN_CLAIM', dateIso + '|' + Date.now());
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}
function alertsReleaseRun_(props) {
  try { props.deleteProperty('ALERTS_RUN_CLAIM'); } catch (e) { /* the stale rule covers it */ }
}
/** EN-5: marks `dateIso` assessed, never moving the marker BACK. True when it advanced. */
function alertsAdvanceMarker_(props, dateIso) {
  try {
    var cur = String(props.getProperty('ALERTS_RUN_MARKER') || '');
    if (cur && cur >= dateIso) return false;
    props.setProperty('ALERTS_RUN_MARKER', dateIso);
    return true;
  } catch (e) { return false; }
}

/** ENG-3. Schedules ONE retry attempt; true on success. Best-effort. */
function alertsScheduleRetry_() {
  try {
    alertsClearRetryTriggers_();
    ScriptApp.newTrigger(ALERTS_RETRY_HANDLER_).timeBased().after(ALERTS_RETRY_MINUTES_ * 60 * 1000).create();
    return true;
  } catch (e) {
    Logger.log('alertsScheduleRetry_ failed: %s', e);
    return false;
  }
}

/** ENG-3. Deletes any pending one-shot alerts retry. Best-effort. */
function alertsClearRetryTriggers_() {
  try {
    const triggers = ScriptApp.getProjectTriggers();
    for (let i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === ALERTS_RETRY_HANDLER_) ScriptApp.deleteTrigger(triggers[i]);
    }
  } catch (e) { /* best-effort */ }
}

/**
 * O-5: pure outcome string for the daily run (tests/unit/alerts*.test.js).
 * `ok <date>: N assessed, K fired, …` or `FAILED-PARTIAL <date>: E error(s) …`.
 * ENG-3: `opts.lateLatest` (the run assessed after the readiness cutoff with
 * the day's DQE data still missing) leads `LATE`, and a run where EVERY
 * department came back `no-data` leads `EMPTY` -- both are bad prefixes
 * (HEALTH_BAD_PREFIXES_), so a day the alerts could not really assess no
 * longer reads green on the Health page.
 */
function alertsOutcomeString_(dateIso, results, opts) {
  opts = opts || {};
  var counts = {};
  // Step 5c: reason rows (AlertReasons.gs) are reported in their own segment;
  // the dept counts, EMPTY and "fired" stay about the answer-rate rule.
  var reasonRows = (results || []).filter(function (r) { return r && r.reason; });
  var deptRows = (results || []).filter(function (r) { return !(r && r.reason); });
  deptRows.forEach(function (r) {
    var st = String((r && r.status) || 'unknown');
    counts[st] = (counts[st] || 0) + 1;
  });
  var reasonErrors = reasonRows.filter(function (r) { return r.status === 'error'; }).length;
  var reasonFired = reasonRows.filter(function (r) { return r.status === 'sent'; }).length;
  // RUN-2: a reason that could not be CHECKED (its data was unreachable or not
  // loaded) is not an ok run -- the row says `skipped`, which read green.
  var reasonUnchecked = reasonRows.filter(function (r) { return r.unevaluated === true; }).length;
  // SIG-7 (cycle 262, scan F18): a reason whose window holds a day with no
  // agent data logs `no-data` ("not assessed"), so it is not a check that
  // passed. It is named on its own and does NOT turn the run amber: a small
  // department with a quiet weekday reads this way for days, and a missing
  // import already leads LATE or EMPTY.
  var reasonNoData = reasonRows.filter(function (r) { return r.status === 'no-data' && r.unevaluated !== true; }).length;
  // SIG-6 (cycle 262, scan F17): below its threshold, and nobody to email.
  var unsent = deptRows.filter(function (r) { return r && r.status === 'no-recipients'; })
    .map(function (r) { return String(r.department || '?'); });
  var n = deptRows.length;
  var errors = counts.error || 0;
  var fired = counts.sent || 0;
  var detail = Object.keys(counts).sort().map(function (k) { return counts[k] + ' ' + k; }).join(', ');
  var lead;
  var unlogged = (results && results.logFailures) ? results.logFailures.length : 0;   // ENG-7
  if (errors || reasonErrors) lead = 'FAILED-PARTIAL ' + dateIso + ': ' + (errors + reasonErrors) + ' dept error(s); ';
  else if (unlogged) lead = 'FAILED-LOG ' + dateIso + ': ' + unlogged + ' Alert Log row(s) not written (sends stand); ';
  else if (opts.lateLatest) lead = 'LATE ' + dateIso + ': DQE data was still only through ' + opts.lateLatest
    + ' at the ' + ALERTS_CUTOFF_HOUR_ + ':00 cutoff; ';
  // F19 (broad-scan 2026-10-14): EMPTY is judged over the ASSESSED depts.
  // `skipped` rows (an inactive dept, a duplicate row, a skip date) are config,
  // not data -- counting them in the denominator meant one Active=FALSE row
  // made EMPTY unreachable, so a run where every assessed dept read no-data
  // was recorded `ok` and Health stayed green.
  else if (n - (counts.skipped || 0) > 0 && (counts['no-data'] || 0) === n - (counts.skipped || 0)) {
    lead = 'EMPTY ' + dateIso + ': every dept had no data; ';
  }
  // SIG-6: the alert that should have gone out reached no one. The interim
  // record (RUN-4) keeps its own lead; the final one replaces it with this.
  else if (unsent.length && !opts.reasonsPending) {
    lead = 'WARN ' + dateIso + ': ' + unsent.length + ' dept(s) below the threshold had NO ONE to email ('
      + unsent.join(', ') + ') -- add a manager in Access Control, an Extra Recipient, or list the ALL manager in '
      + 'ALL_DEPT_NOTIFY_OPT_IN; '
      + (opts.configFellBack ? 'the rules were read from the Alert Config SHEET because Neon was unreachable; ' : '');
  }
  else if (reasonUnchecked) {
    lead = 'INCONCLUSIVE ' + dateIso + ': ' + reasonUnchecked + ' alert reason(s) could not be checked (see the Alert Log); ';
  }
  // RUN-4: the interim record written between the department alerts and the
  // reasons. A finished run overwrites it; a run stopped inside the reasons
  // leaves it, and must not read ok.
  else if (opts.reasonsPending) {
    lead = 'INCONCLUSIVE ' + dateIso + ': the alert reasons had not finished when this was recorded; ';
  }
  // RUN-10: the rules came from the sheet because Neon (CONFIG_SOURCE=neon)
  // was unreachable -- a needs-attention outcome, not a plain ok.
  else if (opts.configFellBack) {
    lead = 'WARN ' + dateIso + ': the alert rules were read from the Alert Config SHEET because Neon was unreachable '
      + '(they may be out of date); ';
  }
  else lead = 'ok ' + dateIso + ': ';
  var head = lead + n + ' dept(s) assessed, ' + fired + ' fired'
    + (detail ? ' (' + detail + ')' : '')
    + (reasonRows.length ? '; reasons: ' + (reasonRows.length - reasonUnchecked - reasonNoData) + ' checked, ' + reasonFired + ' fired'
        + (reasonUnchecked ? ', ' + reasonUnchecked + ' not checked' : '')
        + (reasonNoData ? ', ' + reasonNoData + ' not assessed (no agent data on a day in the window)' : '') : '');
  return head + '. At ' + new Date();
}

/**
 * ENG-7: the run finished but some Alert Log rows did not land. One admin
 * email naming them, and which depts were emailed, so nobody re-sends to
 * reconstruct a log that only failed to WRITE.
 */
function alertsNotifyLogFailures_(dateIso, results) {
  try {
    var to = getAdminEmails_().join(',');
    if (!to) return;
    var lf = results.logFailures || [];
    var sent = results.sentDepts || [];
    var lines = lf.map(function (f) { return f.department + ' (' + f.status + '): ' + f.error; });
    sendAppEmail_({
      to: to,
      subject: '[Dashboard] Daily alerts: ' + lf.length + ' Alert Log row(s) not written for ' + dateIso,
      notice: {
        tone: 'warn', kicker: 'Admin notice · Daily alerts', title: 'Alert Log rows not written',
        subtitle: 'The run finished; the audit rows below did not land',
        tiles: [{ label: 'Date assessed', value: dateIso },
                { label: 'Rows not logged', value: String(lf.length), tone: 'warn' },
                { label: 'Alerts sent', value: String(sent.length), sub: sent.join(', ') || 'none' }],
        callout: { kicker: 'Do not re-send', html: 'Every department was assessed and the emails above went out. '
          + 'Only the Alert Log append failed, so a manual Send would email the same managers again.', tone: 'warn' },
        mono: { title: 'Unlogged rows', text: lines.join('\n') },
        ctaUrl: appDashUrl_('#/admin/alerts'), ctaLabel: 'Open Alerts',
        footerHtml: 'Sent by the daily alerts trigger when an Alert Log append fails (ENG-7).',
      },
      body: 'Daily alerts for ' + dateIso + ' finished, but ' + lf.length + ' Alert Log row(s) were not written:\n'
        + lines.join('\n') + '\n\nAlerts sent: ' + (sent.join(', ') || 'none')
        + '\nDo not re-send: only the log append failed.',
    });
  } catch (e) { Logger.log('alertsNotifyLogFailures_: ' + (e && e.message ? e.message : e)); }
}

/**
 * SF-5 (broad-scan 2026-11-24, scan F34): a department whose alert could not
 * be assessed or SENT (a quota, a malformed address in ADMIN_EMAILS used as
 * Cc) logged an `error` row and turned the outcome FAILED-PARTIAL -- but
 * nobody was told, and the run marker was set, so nothing retried. The
 * digests and the queue report email the admins on the same failure; alerts
 * now do too. Trigger path only (a manual Send shows its results on screen).
 * Best-effort, never throws.
 */
function alertsNotifyDeptErrors_(dateIso, results) {
  try {
    var errs = (results || []).filter(function (r) { return r && !r.reason && r.status === 'error'; });
    if (!errs.length) return;
    var to = getAdminEmails_().join(',');
    if (!to) return;
    var sent = (results || []).filter(function (r) { return r && !r.reason && r.status === 'sent'; })
      .map(function (r) { return r.department; });
    var lines = errs.map(function (r) { return r.department + ': ' + String(r.notes || '').slice(0, 300); });
    sendAppEmail_({
      to: to,
      subject: '[Dashboard] Daily alerts: ' + errs.length + ' department(s) not alerted for ' + dateIso,
      notice: {
        tone: 'bad', kicker: 'Admin notice · Daily alerts', title: errs.length + ' department alert(s) failed',
        subtitle: 'The rest of the run finished; these departments were not alerted',
        tiles: [{ label: 'Date assessed', value: dateIso },
                { label: 'Failed', value: String(errs.length), tone: 'bad' },
                { label: 'Alerts sent', value: String(sent.length), sub: sent.join(', ') || 'none' }],
        callout: { kicker: 'To re-send', html: 'Fix the cause below, then open Alerts and use Preview for ' + appEsc_(dateIso)
          + ' to see who is below the threshold. Send emails every below-threshold department again, '
          + 'including the ones already sent above.', tone: 'warn' },
        mono: { title: 'Failed departments', text: lines.join('\n') },
        ctaUrl: appDashUrl_('#/admin/alerts'), ctaLabel: 'Open Alerts',
        footerHtml: 'Sent by the daily alerts trigger when a department errors (SF-5).',
      },
      body: 'Daily alerts for ' + dateIso + ': ' + errs.length + ' department(s) could not be alerted:\n'
        + lines.join('\n') + '\n\nAlerts sent: ' + (sent.join(', ') || 'none')
        + '\nFix the cause, then use Alerts -> Preview / Send for ' + dateIso + ' (Send re-emails every below-threshold department).',
    });
  } catch (e) { Logger.log('alertsNotifyDeptErrors_: ' + (e && e.message ? e.message : e)); }
}

/** O-5: the *_LAST / *_LAST_RESULT pair the Health page's outcome table reads. */
function recordAlertsOutcome_(outcome) {
  try {
    var props = PropertiesService.getScriptProperties();
    props.setProperty('ALERTS_LAST', new Date().toISOString());
    props.setProperty('ALERTS_LAST_RESULT', outcome);
  } catch (e) { /* best-effort */ }
}

/**
 * Core engine: iterates the Alert Config, computes each active
 * dept's answer rate for the date, decides whether to fire, and
 * sends + logs. Returns an array of per-dept result records the
 * UI can render. Logs all results to the Alert Log sheet so the
 * full history is queryable independently of UI sessions.
 */
function runAlertsCore_(dateIso, dryRun, triggeredBy, hooks) {
  // F2: pre-flight the Alert Log BEFORE any email is sent. appendAlertLog_
  // silently no-ops when the sheet is missing (e.g. setup() not re-run),
  // which would let real sends go out with no audit row. Fail fast here so
  // either every per-dept outcome is logged or nothing is sent. The trigger
  // path (runDailyAlerts_) catches this and emails admins; the UI surfaces it.
  if (!openSpreadsheet_().getSheetByName(SHEETS.ALERT_LOG)) {
    throw new Error('Alert Log sheet missing -- run setup() before running alerts. '
      + 'Every alert outcome must be logged.');
  }

  // EN-2 (broad-scan 2026-10-01): NO script lock here any more. F4 held the
  // project-wide lock across every dept's compute, Access Control read and
  // manager send -- minutes at 8 AM -- so the 8 AM digests (15 s wait) and
  // coaching (30 s) dropped their runs and every escalation write / admin save
  // failed with "another write is in progress". Real-send de-duplication now
  // rides the date CLAIM (alertsClaimRun_: a property set under a SHORT lock),
  // taken by both callers: the trigger path (ENG-4) and sendAlerts (manual).
  // Preview (dryRun) never needed either.
  const cfg = readAlertConfig_();
  const results = [];

  // Every per-dept outcome of every run -- preview or real -- is
  // appended to the Alert Log. Preview rows are distinguished by
  // prefixing the Triggered By column with "preview:" and by the
  // `would-send` status (vs real `sent`); other statuses are shared
  // between modes. Logging previews leaves a fingerprint of "Robin
  // looked at 2026-05-19 at 9:13am" which would otherwise vanish at
  // session end.
  const loggedBy = dryRun ? ('preview:' + (triggeredBy || '')) : (triggeredBy || '');
  // ENG-7 (broad-scan 2026-10-12): a failed Alert Log append NEVER throws out
  // of here. It used to: the append after a SEND threw, the per-dept catch
  // tried to log an `error` row (which threw again), and the run aborted
  // mid-way -- the remaining depts were never assessed, and the failure
  // email's "re-send by hand" re-alerted every dept already emailed. Now the
  // run finishes, the unlogged rows are named on the result
  // (`results.logFailures`) and in each record's notes, and the trigger path
  // emails the admins the list. (The F2 pre-flight above still refuses to
  // send at all when the sheet is missing.)
  const logFailures = [];
  const sentDepts = [];
  const pushAndLog = function (rec) {
    results.push(rec);
    if (rec && rec.status === 'sent') sentDepts.push(rec.department);
    try {
      // Step 5c: a reason row (AlertReasons.gs) is tagged `reason:<kind>:` so
      // the drift chip (daily-trigger rows only) and History never count it.
      appendAlertLog_(rec, rec && rec.reason ? ('reason:' + rec.reason + ':' + loggedBy) : loggedBy, dateIso);
    } catch (logErr) {
      const why = (logErr && logErr.message) ? logErr.message : String(logErr);
      logFailures.push({ department: rec.department, status: rec.status, error: why });
      rec.notes = String(rec.notes || '') + ' [NOT written to the Alert Log: ' + why + ']';
      rec.logFailed = true;   // a per-row FIELD the modal can count (an array property does not serialize)
      Logger.log('runAlertsCore_: Alert Log append failed for %s (%s): %s', rec.department, rec.status, why);
    }
  };

  // E8: Skip Dates honored ONLY on the time-triggered path. Manual
  // sends from the UI explicitly bypass this so an admin can still
  // force-send on a holiday if needed (e.g. catching up after a
  // post-holiday review). Matches the INV-33 policy.
  const honorSkipDates = (triggeredBy === 'daily-trigger');

  // O-3: real dept headers, resolved once per run. Best-effort -- if the
  // roster read fails, validation is skipped (null set = old behavior)
  // rather than erroring every dept.
  let alertKnownDeptSet = null;
  try {
    alertKnownDeptSet = {};
    getAllDepartments_().forEach(function (d) { alertKnownDeptSet[d] = true; });
    if (!Object.keys(alertKnownDeptSet).length) alertKnownDeptSet = null;
  } catch (deptErr) { alertKnownDeptSet = null; }

  try {
  cfg.forEach(function (entry) {
    // OPS-9: a duplicate dept row (first row wins; see
    // parseAlertConfigValues_) must not re-evaluate + re-email the dept.
    // Logged as `skipped` so the hand-edit is visible in the Alert Log.
    if (entry.duplicateRow) {
      pushAndLog({
        department: entry.department,
        status: 'skipped',
        answerRate: null,
        threshold: entry.threshold,
        recipients: [],
        notes: 'Duplicate Alert Config row for this department -- the FIRST row wins. '
             + 'Remove this row via the modal editor.',
      });
      return;
    }
    // F4: a dept configured with an invalid threshold (blank / <=0 /
    // non-numeric) would otherwise be silently un-monitored. Surface it as an
    // `error` outcome (visible in the Alert Log + modal results) so the
    // misconfiguration is caught instead of the dept quietly going dark.
    if (entry.invalidThreshold) {
      pushAndLog({
        department: entry.department,
        status: 'error',
        answerRate: null,
        threshold: entry.threshold,
        recipients: [],
        notes: 'Invalid threshold in Alert Config ("' + (entry.thresholdRaw || '') + '") -- '
             + 'department NOT monitored. Set a positive number (e.g. 80).',
      });
      return;
    }
    // O-3 (the F4 pattern, for the Department cell): a dept name matching no
    // DO NOT EDIT! header yields an empty roster -> rung 0 -> a perpetual,
    // plausible-looking `no-data`, so a renamed/typo'd dept silently stops
    // being monitored forever. Surface it as an `error` outcome instead.
    // Exact match -- the roster join is case-sensitive (INV-04).
    if (alertKnownDeptSet && !alertKnownDeptSet[entry.department]) {
      pushAndLog({
        department: entry.department,
        status: 'error',
        answerRate: null,
        threshold: entry.threshold,
        recipients: [],
        notes: 'Department not found on the roster sheet (renamed or typo?) -- '
             + 'NOT monitored. Fix the Department cell to match the DO NOT EDIT! '
             + 'header exactly (case-sensitive).',
      });
      return;
    }
    if (!entry.active) {
      pushAndLog({
        department: entry.department,
        status: 'skipped',
        answerRate: null,
        threshold: entry.threshold,
        recipients: [],
        notes: 'Inactive in Alert Config',
      });
      return;
    }
    // #81: an exception day is never assessed -- its data is left out of every
    // figure, so "no data" would be the wrong outcome to log. Not gated on
    // honorSkipDates: a preview of that day says the same thing.
    const excDay = (typeof exceptionDayFor_ === 'function') ? exceptionDayFor_(dateIso, entry.department) : null;
    if (excDay) {
      pushAndLog({
        department: entry.department,
        status: 'skipped',
        answerRate: null,
        threshold: entry.threshold,
        recipients: [],
        notes: 'Exception day (' + dateIso + '): ' + (excDay.reason || 'excluded') + ' -- not assessed',
      });
      return;
    }
    if (honorSkipDates && isDateInSkipRanges_(dateIso, entry.skipDates)) {
      pushAndLog({
        department: entry.department,
        status: 'skipped',
        answerRate: null,
        threshold: entry.threshold,
        recipients: [],
        notes: 'Skip date match (' + dateIso + ') in Alert Config',
      });
      return;
    }
    try {
      const roster = getRosterForDepartment_(entry.department);
      const stats  = computeDeptAnswerRateForDate_(entry.department, dateIso, roster);

      // No call activity for the date -- skip without alerting.
      // Treat as "no data" rather than "0% answer rate" which
      // would otherwise misfire below-threshold every quiet day.
      if (stats.rung === 0) {
        pushAndLog({
          department: entry.department,
          status: 'no-data',
          answerRate: null,
          threshold: entry.threshold,
          recipients: [],
          notes: 'No call activity on ' + dateIso,
        });
        return;
      }

      const invalidRecipients = [];   // EN-8
      const recipientsTo = resolveRecipients_(entry, invalidRecipients);
      const invalidNote = invalidRecipients.length
        ? ' (skipped ' + invalidRecipients.length + ' invalid address' + (invalidRecipients.length === 1 ? '' : 'es')
          + ': ' + invalidRecipients.join(', ') + ')'
        : '';
      const recipientsCc = getAdminEmails_();

      // Step 5a: the threshold actually applied is the STRICTER of the
      // admin's and the department manager's (a manager may only raise it;
      // their value is inert while the manager layer is switched off). The
      // log and the email carry the applied value; the note names its source.
      // (typeof: the unit suites load files selectively; production's one
      // global scope always has Notifications.gs.)
      const eff = (typeof alertEffectiveThreshold_ === 'function') ? alertEffectiveThreshold_(entry)
        : { threshold: entry.threshold, admin: entry.threshold, manager: null, source: 'admin' };
      const effNote = eff.source === 'manager'
        ? ' (manager-set ' + eff.threshold + '%, stricter than the admin\'s ' + eff.admin + '%)' : '';

      // Above threshold = healthy. Log but don't send.
      if (stats.pct >= eff.threshold) {
        pushAndLog({
          department: entry.department,
          status: 'above-threshold',
          answerRate: round1_(stats.pct),
          threshold: eff.threshold,
          recipients: recipientsTo,
          notes: 'Above threshold; no alert sent' + effNote,
        });
        return;
      }

      if (recipientsTo.length === 0) {
        pushAndLog({
          department: entry.department,
          status: 'no-recipients',
          answerRate: round1_(stats.pct),
          threshold: eff.threshold,
          recipients: [],
          notes: 'No manager in Access Control and no Extra Recipients configured' + invalidNote + effNote,
        });
        return;
      }

      // Send (unless dry-run).
      let sentStatus = 'would-send';
      let sentNotes  = 'Preview mode (dry run)';
      if (!dryRun) {
        sendAlertEmail_(eff.threshold === entry.threshold ? entry : alertEntryWithThreshold_(entry, eff.threshold),
          dateIso, stats, recipientsTo, recipientsCc);
        sentStatus = 'sent';
        sentNotes  = 'Sent to ' + recipientsTo.length + ' recipient'
                   + (recipientsTo.length === 1 ? '' : 's');
      }
      sentNotes += invalidNote + effNote;   // EN-8
      pushAndLog({
        department: entry.department,
        status: sentStatus,
        answerRate: round1_(stats.pct),
        threshold: eff.threshold,
        recipients: recipientsTo,
        notes: sentNotes,
      });
    } catch (e) {
      Logger.log('Alert processing failed for %s: %s', entry.department, e);
      pushAndLog({
        department: entry.department,
        status: 'error',
        answerRate: null,
        threshold: entry.threshold,
        recipients: [],
        notes: (e && e.message) ? e.message : String(e),
      });
    }
  });
  // RUN-4: the department alerts are all out. The daily trigger records that
  // HERE (its `hooks.afterDepts`), before the reasons -- which read Neon, and a
  // connect that hangs there is killed at the execution ceiling with nothing
  // recorded, leaving a run whose alerts were sent looking interrupted and
  // re-sendable. Best-effort: the hook never fails the run.
  if (hooks && typeof hooks.afterDepts === 'function') {
    try { hooks.afterDepts(results.slice()); }
    catch (hookErr) { Logger.log('runAlertsCore_: afterDepts hook failed: %s', hookErr); }
  }
  // Step 5c: the admin-only alert REASONS ride the same run, date, claim and
  // log. Never throws: a reason's own failure is an `error` row.
  if (typeof runAlertReasons_ === 'function') {
    runAlertReasons_(dateIso, dryRun, honorSkipDates, cfg, pushAndLog);
  }
  } catch (runErr) {
    // ENG-7: anything that still escapes carries the depts ALREADY emailed, so
    // the failure email can say which ones a manual re-send would repeat.
    try { runErr.alertsSent = sentDepts.slice(); } catch (ae) { /* frozen error */ }
    throw runErr;
  }

  // GCA-6: the Overview blob carries each tile's "alerted" flag and its key
  // has no Alert Log dimension, so a blob cached before this run kept showing
  // no flag for the rest of its TTL. A run that sent anything drops it; the
  // next Overview load recomputes with the flags. Best-effort.
  if (!dryRun && sentDepts.length && typeof overviewCacheKey_ === 'function') {
    try { CacheService.getScriptCache().remove(overviewCacheKey_()); }
    catch (bustErr) { Logger.log('runAlertsCore_: Overview cache bust failed (flags follow at the TTL): %s', bustErr); }
  }

  results.logFailures = logFailures;   // ENG-7 (not serialized to the client; each row's logFailed + notes carry it)
  results.sentDepts = sentDepts;
  return results;
}

/**
 * Per-dept rollup of yesterday's DQE Historical Data rows. Skips
 * queue-sentinel rows. Also collects per-agent "low" outliers
 * (under ALERT_LOW_AGENT_THRESHOLD% answer rate) so the email
 * can highlight individuals.
 */
// OPS-11: ONE full-sheet scan per RUN, not per dept. The date-filtered
// per-agent tuples are memoized per execution (Apps Script globals are
// per-execution, so no cross-run staleness); each dept then filters the
// small per-date subset by its roster. ~14 configured depts previously
// re-read the whole multi-year sheet 14x per run -- linear-in-history
// waste that lengthened exactly the lock-hold window OPS-2 cares about.
// Step 5a: the memo holds a WINDOW (from..to, rows bucketed by date) so the
// Notifications history ("would this rule have fired?") reads N days in one
// span read instead of N; a single-date run is the from === to case.
var ALERT_DATE_ROWS_MEMO_ = { from: null, to: null, byDate: null };   // var, not let: per-execution, and the test harness resets it (F39)
function alertRowsForDate_(dateIso) {
  const m = ALERT_DATE_ROWS_MEMO_;
  if (m && m.byDate && m.from <= dateIso && dateIso <= m.to) return m.byDate[dateIso] || [];
  return alertRowsForRange_(dateIso, dateIso)[dateIso] || [];
}

/** Every DQE row from..to (inclusive ISO dates) as alert tuples, bucketed by
 *  date. ONE read for the whole window (DAL or a bounded sheet span). */
function alertRowsForRange_(fromIso, toIso) {
  const m = ALERT_DATE_ROWS_MEMO_;
  if (m && m.byDate && m.from === fromIso && m.to === toIso) return m.byDate;
  const byDate = {};
  // Shared classifier so the two sources produce byte-identical output: same
  // INV-23 sentinel skip, same numeric coercion.
  const accept = function (agent, rung, missed, answered, queueSplit, dateIso) {
    if (!dateIso || dateIso < fromIso || dateIso > toIso) return;
    const a = String(agent || '').trim();
    if (!a) return;
    if (/^A_Q_/.test(a) || a === 'Backup CSR') return;   // INV-23 sentinels
    (byDate[dateIso] = byDate[dateIso] || []).push({ agent: a, rung: Number(rung) || 0,
                missed: Number(missed) || 0, answered: Number(answered) || 0,
                // Adoption round: carried so computeDeptAnswerRateForDate_ can
                // narrow per dept (the memo is SHARED across depts -- narrowing
                // happens on clones there, never here).
                queueSplit: String(queueSplit == null ? '' : queueSplit).trim(),
                dateIso: dateIso });
  };

  // B-2 DAL cutover. This reader was left on the sheet when the other DQE
  // readers were cut over, and the omission is the dangerous kind: with
  // DQE_READ_SOURCE=neon and the sheet trimmed (the documented end state that
  // F-35 exists to permit), a PRESENT-but-aged sheet yields zero rows for
  // yesterday -> stats.rung === 0 -> every dept logs `no-data` -> the
  // low-answer-rate alerts stop firing entirely, with a full and
  // plausible-looking Alert Log. Same neonCapable / neonDqeRowsUsable_ /
  // fall-back-to-sheet shape as computeSummary_ and computeActiveAgentsInRange_.
  const dqeSource = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  const neonCapable = (dqeSource === 'neon' && typeof neonFetchDqeRows_ === 'function');
  let usedNeon = false;
  if (neonCapable) {
    try {
      const _t0 = Date.now();
      const dalRows = neonFetchDqeRows_(fromIso, toIso);
      if (neonDqeRowsUsable_(dalRows)) {   // LM2: reachable-empty is trusted
        for (let i = 0; i < dalRows.length; i++) {
          const row = dalRows[i];
          // accept() re-checks the window: belt-and-braces; the query is date-bounded
          accept(row.agent, row.totalRung, row.totalMissed, row.totalAnswered, row.queueSplit, row.dateIso);
        }
        usedNeon = true;
        if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('alertRows', 'neon', _t0, dalRows.length);
      }
    } catch (e) {
      Logger.log('alertRowsForDate_: neon read failed, falling back to sheet: '
        + (e && e.message ? e.message : e));
      usedNeon = false;
      Object.keys(byDate).forEach(function (k) { delete byDate[k]; });   // discard a partial neon fill before the sheet re-reads
    }
  }

  if (!usedNeon) {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.HISTORICAL);
    // F-35: hard-require the sheet only when it IS the read source. On the neon
    // path a missing sheet must not throw the whole alert run -- Neon already
    // failed or returned unusable, and serving zero rows (every dept `no-data`)
    // is the honest outcome there.
    if (!sheet) {
      if (!neonCapable) throw new Error('Sheet "' + SHEETS.HISTORICAL + '" not found.');
      Logger.log('alertRowsForRange_: neon unusable AND no DQE sheet -- no rows for ' + fromIso + '..' + toIso + '.');
    } else {
      const lastRow = sheet.getLastRow();
      if (lastRow >= 2) {
        const ssTZ = ss.getSpreadsheetTimeZone();
        // Adoption round: read through col AI (REP-10-bounded) so the sheet
        // path carries queue_split like the DAL does. Display read for the
        // split cell is unnecessary here -- the cell is plain-texted JSON.
        const alertNumCols = Math.min(HISTORICAL_COLS.QUEUE_SPLIT, sheet.getMaxColumns());
        // R41: bounded SPAN read. This asks a ONE-DAY question and was reading
        // the whole sheet to answer it. No ext derivation here, so the span is
        // the only read needed. The per-row date filter below STAYS -- the span
        // bounds the read, it does not replace the filter (the sheet is not
        // reliably date-ordered).
        const span = dqeWindowRowSpan_(sheet, lastRow, fromIso, toIso, ssTZ);
        const values = span
          ? sheet.getRange(span.startRow, 1, span.numRows, alertNumCols).getValues() : [];
        for (let i = 0; i < values.length; i++) {
          const r = values[i];
          const dIso = rowDateIso_(r[HISTORICAL_COLS.DATE - 1], ssTZ);
          // accept() drops a dIso outside from..to: the per-row filter stays
          accept(r[HISTORICAL_COLS.AGENT - 1],
                 r[HISTORICAL_COLS.TOTAL_RUNG - 1],
                 r[HISTORICAL_COLS.TOTAL_MISSED - 1],
                 r[HISTORICAL_COLS.TOTAL_ANSWERED - 1],
                 alertNumCols >= HISTORICAL_COLS.QUEUE_SPLIT ? r[HISTORICAL_COLS.QUEUE_SPLIT - 1] : '',
                 dIso);
        }
      }
    }
  }
  ALERT_DATE_ROWS_MEMO_ = { from: fromIso, to: toIso, byDate: byDate };
  return byDate;
}

function computeDeptAnswerRateForDate_(dept, dateIso, roster) {
  const rosterSet = {};
  for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;

  // Queue-split adoption: the alert threshold must be evaluated on the SAME
  // number the dashboard displays for this dept. The memoized row array is
  // shared across every dept's pass, so narrowing runs on clones
  // (queueSplitNarrowedCopy_); off = the shared rows untouched. The rows
  // synthesize the DAL field names the shared helper reads (totalRung etc.).
  let dateRows = alertRowsForDate_(dateIso);
  if (typeof getQueueSplitScope_ === 'function' && getQueueSplitScope_() === 'dept'
      && typeof queueSplitNarrowedCopy_ === 'function') {
    const deptRows = [];
    for (let i = 0; i < dateRows.length; i++) {
      const r = dateRows[i];
      if (!rosterSet[r.agent]) continue;
      deptRows.push({ agent: r.agent, dateIso: r.dateIso, queueSplit: r.queueSplit,
                      totalRung: r.rung, totalMissed: r.missed, totalAnswered: r.answered,
                      totalUnique: 0, tttSec: 0, attSec: 0 });
    }
    dateRows = queueSplitNarrowedCopy_(deptRows, dept).rows.map(function (r) {
      return { agent: r.agent, rung: r.totalRung, missed: r.totalMissed, answered: r.totalAnswered };
    });
  }

  let rung = 0, answered = 0, missed = 0;
  const lowAgents = [];
  const agents = [];   // Step 5c: every roster agent with answerable calls (AlertReasons.gs)

  for (let i = 0; i < dateRows.length; i++) {
    const r = dateRows[i];
    if (!rosterSet[r.agent]) continue;

    const aRung     = r.rung;
    const aMissed   = r.missed;
    const aAnswered = r.answered;

    rung += aRung; answered += aAnswered; missed += aMissed;

    if (answerRateDenom_(aAnswered, aMissed, aRung) > 0) {
      const aPct = answerRatePct_(aAnswered, aMissed, aRung);   // DD-2: one formula
      agents.push({ name: r.agent, rung: aRung, answered: aAnswered, missed: aMissed, pct: round1_(aPct) });
      if (aPct < ALERT_LOW_AGENT_THRESHOLD) {
        lowAgents.push({
          name: r.agent, rung: aRung, answered: aAnswered, missed: aMissed,
          pct: round1_(aPct),
        });
      }
    }
  }
  lowAgents.sort(function (a, b) { return a.pct - b.pct; });
  return {
    rung: rung, answered: answered, missed: missed,
    pct: answerRatePct_(answered, missed, rung),   // DD-2: one formula (ANSWER_RATE_FORMULA)
    lowAgents: lowAgents,
    agents: agents,
  };
}

/**
 * Dept's manager(s) from Access Control + Extra Recipients from
 * the config row. Deduped, blank-filtered. Order: managers first
 * (the people accountable for the dept), then any extras.
 */
function resolveRecipients_(cfgEntry, invalidOut) {
  const out = [];
  const seen = {};
  const add = function (email) {
    const e = String(email || '').trim().toLowerCase();
    if (!e || seen[e]) return;
    seen[e] = true;
    // EN-8 (broad-scan 2026-10-01): MailApp rejects the WHOLE send when one
    // address is malformed, so one bad Access Control or Extra Recipients
    // cell cost the dept its alert (logged as an `error`). Skip it, send to
    // the rest, and report what was skipped (invalidOut) in the Alert Log.
    if (!ALERT_EMAIL_RE_.test(e)) { if (invalidOut) invalidOut.push(e); return; }
    out.push(e);
  };
  const managers = lookupDeptManagers_(cfgEntry.department);
  managers.forEach(add);
  (cfgEntry.extraRecipients || []).forEach(add);
  return out;
}

// EN-8: the deliberately loose shape MailApp accepts -- one @, a dotted
// domain, no whitespace or list separators. Anything else is skipped.
var ALERT_EMAIL_RE_ = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

function lookupDeptManagers_(dept) {
  const optIn = allDeptNotifyOptIn_();
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ACCESS_CONTROL);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  // Width-bounded read (the REP-10 class: getRange past getMaxColumns
  // THROWS, and a pre-agent-role install still has the 3-column sheet).
  // Col 4 is Role; on a narrow sheet it reads undefined -> 'manager'.
  const width = Math.min(4, sheet.getMaxColumns());
  const values = sheet.getRange(2, 1, lastRow - 1, width).getValues();
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const email = String(values[i][0] || '').trim();
    const d     = String(values[i][1] || '').trim();
    if (!email || !d) continue;
    // Alert recipients are MANAGER rows only. Since Phase A this sheet also
    // carries Role=agent rows (same Department column), and the alert body
    // names each under-threshold teammate with per-agent numbers -- exactly
    // the teammate-identity disclosure the agent role's privacy contract
    // forbids, and it fired even with AGENT_ROLE_ENABLED unset (the flag
    // gates sign-in resolution, not this read). Blank Role = legacy manager
    // row; unknown roles fail closed -- both matching getAccessEntries_.
    const role = String(values[i][3] || '').toLowerCase().trim() || 'manager';
    if (role !== 'manager') continue;
    // EML-1 (owner ruling 2026-09-30, reverses B-5's default): an ALL/'*' row
    // (the all-departments manager, Auth.gs) receives dept-manager
    // notifications -- the low-answer-rate alerts AND the new-escalation
    // email, the two callers of this resolver -- ONLY when their address is
    // listed in ALL_DEPT_NOTIFY_OPT_IN. Seeing every dept is not the same as
    // wanting every dept's email. (Multi-dept managers are unaffected: Tier C
    // stores one row per dept, so they match exactly.)
    const isAll = (typeof isAllDeptsSentinel_ === 'function') && isAllDeptsSentinel_(d);
    if (d === dept || (isAll && optIn[email.toLowerCase()])) out.push(email);
  }
  return out;
}

/**
 * EML-1: the ALL/'*' managers who opted IN to every dept's manager
 * notifications -- ALL_DEPT_NOTIFY_OPT_IN, comma/space-separated addresses,
 * matched case-insensitively. Unset/unreadable = nobody (opt-in only).
 */
function allDeptNotifyOptIn_() {
  const out = {};
  let raw = '';
  try { raw = String(PropertiesService.getScriptProperties().getProperty('ALL_DEPT_NOTIFY_OPT_IN') || ''); }
  catch (e) { raw = ''; }
  raw.split(/[,;\s]+/).forEach(function (x) {
    x = String(x || '').trim().toLowerCase();
    if (x) out[x] = true;
  });
  return out;
}

/**
 * Reads the "Alert Config" sheet. Returns one entry per data
 * row. Blank-department rows are dropped (no dept to alert on).
 * A row WITH a department but an invalid threshold (blank, <=0,
 * or non-numeric) is NOT dropped -- it's returned flagged
 * `invalidThreshold:true` so the dept doesn't silently fall out
 * of monitoring (F4): runAlertsCore_ logs an `error` Alert Log
 * row for it and the modal config table flags it, instead of the
 * dept just vanishing with no signal.
 *
 * Schema (row 1 headers): Department | Threshold % | Extra Recipients | Active | Notes | Skip Dates
 */
/**
 * Raw Alert Config rows as a 2D array in column order
 * [Department, Threshold %, Extra Recipients, Active, Notes, Skip Dates],
 * from the ACTIVE source (C3: Neon `alert_config` when CONFIG_SOURCE=neon,
 * else the sheet). The Neon path falls back to the sheet on any error so the
 * flip is safe. readAlertConfig_ applies the SAME parse to either, so parity
 * is exact. Returns [] (never throws) on a missing/empty source.
 */
// RUN-10: set when CONFIG_SOURCE=neon and the rules had to come from the
// SHEET instead (Neon unreachable). Under that setting the sheet is no longer
// written, so its rules can be out of date -- the daily run's outcome says so
// (the digest's RUN-5 note, for the alert rules).
var ALERT_CONFIG_FELL_BACK_ = false;
function alertConfigFellBack_() { return ALERT_CONFIG_FELL_BACK_ === true; }
function alertConfigRawValues_() {
  ALERT_CONFIG_FELL_BACK_ = false;
  if (typeof getConfigSource_ === 'function' && getConfigSource_() === 'neon') {
    const neon = neonAlertConfigRawValues_();
    if (neon !== null) return neon;   // null = unreachable/error -> sheet fallback
    ALERT_CONFIG_FELL_BACK_ = true;
    Logger.log('alertConfigRawValues_: CONFIG_SOURCE=neon but the Neon read failed -- using the Alert Config SHEET, '
      + 'which may be out of date.');
  }
  return sheetAlertConfigRawValues_();
}

/** SHEET-only raw read (no CONFIG_SOURCE dispatch) -- used by the flag-aware
 * reader above and read DIRECTLY by compareAlertConfigSources (F-5). */
function sheetAlertConfigRawValues_() {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ALERT_CONFIG);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  // Width 6 covers the E8 Skip Dates column (added at col F, end of
  // row). Sheets returns empty strings for col F on pre-E8 sheets
  // where setup() ran before the schema bump -- safe to read without
  // re-running setup, because the sheet's maxColumns default (26) is
  // larger than 6.
  let tz = null;
  try { tz = ss.getSpreadsheetTimeZone(); } catch (e) { tz = null; }
  return sheet.getRange(2, 1, lastRow - 1, 6).getValues().map(function (r) {
    const row = r.slice();
    row[5] = alertSkipDatesCell_(row[5], tz);
    return row;
  });
}

/**
 * SIG-1 (cycle 262, scan F44). A Skip Dates cell holding ONE date is a Date
 * value, not text: Sheets coerces a lone `2026-12-25` on entry (a range or a
 * comma list stays text). Its String() form does not parse, so the department
 * was alerted on the very day it was told to skip. Read back as ISO in the
 * SPREADSHEET's timezone (a date cell is midnight there), as the Company
 * Holidays and Exception Days readers do. Text passes through untouched.
 */
function alertSkipDatesCell_(v, tz) {
  if (v instanceof Date || (typeof v === 'number' && isFinite(v))) return rowDateIso_(v, tz);
  return v;
}

/** Lazily create alert_config (no setup() change). */
function ensureAlertConfigTable_(conn) {
  const ddl = conn.createStatement();
  ddl.execute('CREATE TABLE IF NOT EXISTS alert_config ('
    + 'department text PRIMARY KEY, threshold text, extra_recipients text, '
    + 'active boolean NOT NULL DEFAULT true, notes text, skip_dates text)');
  ddl.close();
}

/** Neon -> the same 6-col raw row order; null on unreachable/error. */
function neonAlertConfigRawValues_() {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    ensureAlertConfigTable_(conn);
    const sql = "SELECT COALESCE(json_agg(t ORDER BY t.department), '[]')::text AS j FROM ("
      + 'SELECT department, threshold, extra_recipients, active, notes, skip_dates FROM alert_config) t';
    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'config');   // OD-3
    rs.close(); stmt.close();
    return JSON.parse(json || '[]').map(function (r) {
      return [r.department || '', r.threshold == null ? '' : r.threshold,
              r.extra_recipients || '', (r.active === false ? 'FALSE' : 'TRUE'),
              r.notes || '', r.skip_dates || ''];
    });
  } catch (e) {
    return null;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

function readAlertConfig_() {
  return parseAlertConfigValues_(alertConfigRawValues_());
}

/** The shared raw-rows -> entries parse, applied identically to either
 * source (sheet or Neon) so parity is exact. */
function parseAlertConfigValues_(values) {
  if (!values || !values.length) return [];
  const out = [];
  // OPS-9: dedupe hand-edited duplicate dept rows FIRST-ROW-WINS -- the
  // save-editor's upsert edits the first case-insensitive match, so the
  // first row is the one an admin's edits actually land on. Later rows are
  // kept but FLAGGED (duplicateRow) so the modal can show them; the run
  // loop skips them (two CSR rows used to mean two evaluations + two
  // duplicate alert emails + two log rows). The Neon config path is immune
  // (PK on department); the sheet -- still the default -- was not.
  const seenDept_ = {};
  for (let i = 0; i < values.length; i++) {
    const dept = String(values[i][0] || '').trim();
    if (!dept) continue;
    const dupKey = dept.toLowerCase();
    const duplicateRow = !!seenDept_[dupKey];
    seenDept_[dupKey] = true;
    // F4: a dept row with a bad threshold is flagged, not dropped, so it
    // can't silently fall out of monitoring with no log row / no UI signal.
    const thresholdRaw = String(values[i][1] == null ? '' : values[i][1]).trim();
    const threshold = Number(values[i][1]);
    const invalidThreshold = !isFinite(threshold) || threshold <= 0;
    const extras = String(values[i][2] || '').split(',')
                     .map(function (s) { return s.trim(); })
                     .filter(function (s) { return !!s; });
    // Active = TRUE unless explicitly FALSE/false/0/no.
    const rawActive = values[i][3];
    const active = !(rawActive === false || rawActive === 'FALSE' || rawActive === 'false'
                  || rawActive === 0 || rawActive === 'no' || rawActive === 'No');
    const notes = String(values[i][4] || '').trim();
    const skipDatesRaw = String(values[i][5] || '').trim();
    out.push({
      department: dept,
      duplicateRow: duplicateRow,
      threshold: invalidThreshold ? 0 : threshold,
      thresholdRaw: thresholdRaw,
      invalidThreshold: invalidThreshold,
      extraRecipients: extras,
      active: active,
      notes: notes,
      // Normalized array of {from, to} ISO-date ranges; empty when
      // the cell is empty OR contains only garbage. The raw string is
      // kept for round-trip display in the modal config table so
      // admins see what's in the sheet, not the parsed form.
      skipDatesRaw: skipDatesRaw,
      skipDates: parseSkipDateRanges_(skipDatesRaw),
    });
  }
  return out;
}

// -- C3 Alert Config -> Neon migration (editor-run; data layer only) ------
// Backfill the sheet into Neon + a parity gate, mirroring the C2 Dept Config
// cutover discipline. The reader (alertConfigRawValues_) already honors
// CONFIG_SOURCE with sheet fallback. NOTE: flipping CONFIG_SOURCE=neon makes
// Alert Config editable ONLY via an admin UI (it's hand-edited in the sheet
// today) -- that edit surface is the remaining C3 work before a flip is
// usable; until then, keep CONFIG_SOURCE=sheet.

/** Upsert one alert_config row (department PK). Used by the backfill. */
function neonUpsertAlertConfigRow_(rec) {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) throw new Error('Neon unreachable -- alert_config write skipped.');
  try {
    ensureAlertConfigTable_(conn);
    const sql = 'INSERT INTO alert_config (department, threshold, extra_recipients, active, notes, skip_dates) '
      + 'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (department) DO UPDATE SET '
      + 'threshold=EXCLUDED.threshold, extra_recipients=EXCLUDED.extra_recipients, '
      + 'active=EXCLUDED.active, notes=EXCLUDED.notes, skip_dates=EXCLUDED.skip_dates';
    const st = conn.prepareStatement(sql);
    st.setString(1, rec.department);
    st.setString(2, rec.thresholdRaw == null ? '' : String(rec.thresholdRaw));
    st.setString(3, (rec.extraRecipients || []).join(', '));
    st.setBoolean(4, !!rec.active);
    st.setString(5, rec.notes || '');
    st.setString(6, rec.skipDatesRaw || '');
    st.executeUpdate();
    st.close();
    // EGC-7 (cycle 262, scan F61): the primary key is exact-case, the readers
    // are not. A hand-typed `csr` backfilled from the sheet and `CSR` saved in
    // the editor were two rows, either of which could be the live one. After
    // the upsert, so a failure here leaves a spare row, never none.
    const old = conn.prepareStatement('DELETE FROM alert_config WHERE lower(department)=lower(?) AND department<>?');
    old.setString(1, rec.department);
    old.setString(2, rec.department);
    old.executeUpdate();
    old.close();
  } finally {
    try { conn.close(); } catch (e) {}
  }
}

function backfillAlertConfigToNeon() {
  assertAdmin_();
  // Read the SHEET explicitly (not the flag-aware reader) so the backfill
  // always copies sheet -> Neon regardless of CONFIG_SOURCE.
  // SIG-1: through the one sheet reader, so a coerced single skip date is
  // copied as its ISO text rather than as "Fri Dec 25 2026 ...".
  let n = 0;
  const seen = {};   // EGC-7: FIRST row wins on a duplicated department, as parseAlertConfigValues_ reads the sheet
  sheetAlertConfigRawValues_().forEach(function (r) {
    const dept = String(r[0] || '').trim();
    if (!dept || seen[dept.toLowerCase()]) return;
    seen[dept.toLowerCase()] = true;
    neonUpsertAlertConfigRow_({
      department: dept, thresholdRaw: String(r[1] == null ? '' : r[1]).trim(),
      extraRecipients: String(r[2] || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
      active: !(r[3] === false || r[3] === 'FALSE' || r[3] === 'false' || r[3] === 0 || r[3] === 'no' || r[3] === 'No'),
      notes: String(r[4] || '').trim(), skipDatesRaw: String(r[5] || '').trim(),
    });
    n++;
  });
  Logger.log('backfillAlertConfigToNeon: upserted %s row(s).', n);
  return { upserted: n };
}

function compareAlertConfigSources() {
  assertAdmin_();
  // F42: an ORDERED [key, fingerprint] list -- the old key->value map kept the
  // LAST row of a duplicated key while the live run loop honours the first.
  const norm = function (rows) {
    return rows.map(function (e) {
      // Case-folded like parseAlertConfigValues_'s OPS-9 duplicate key.
      return [String(e.department).toLowerCase(), JSON.stringify([e.threshold, e.extraRecipients, e.active, e.notes, e.skipDatesRaw])];
    });
  };
  // Read each source DIRECTLY -- never through the flag-aware reader, and
  // never by flipping the live CONFIG_SOURCE property (F-5). The old
  // property round-trip had two flaws: (1) the flag-aware reader silently
  // falls back to the SHEET when Neon is unreachable, so a Neon outage
  // compared the sheet against itself and reported PARITY CLEAN -- a false
  // green light to flip CONFIG_SOURCE against an empty/stale table; (2)
  // Script Properties are global, so concurrent requests briefly read the
  // flipped source. Neon-unreachable now returns clean:false + error.
  const sheetRows = parseAlertConfigValues_(sheetAlertConfigRawValues_());
  const neonRaw = neonAlertConfigRawValues_();
  if (neonRaw === null) {
    Logger.log('compareAlertConfigSources: NEON UNREACHABLE -- no comparison performed. '
      + 'Do NOT flip CONFIG_SOURCE on this result.');
    return { clean: false, compared: 0, error: 'Neon unreachable -- no comparison performed.',
             missingInNeon: [], missingInSheet: [], mismatched: [], duplicates: [] };
  }
  const neonRows = parseAlertConfigValues_(neonRaw);
  return configSourceCompare_('compareAlertConfigSources', norm(sheetRows), norm(neonRows));
}

// -- C3 Alert Config WRITE path (admin editor RPCs) -----------------------
// Public, admin-gated CRUD so the per-dept threshold/recipients config is
// edited from the Alerts modal instead of by hand. Writes the ACTIVE source
// (Neon when CONFIG_SOURCE=neon, else the sheet) -- the same dispatch C2 uses.
// INV-01 config-write mitigations: assertAdmin_ + validation + LockService
// (+ a Logger.log audit line). Keyed by department (one alert row per dept).

function saveAlertConfigRow(req) {
  assertAdmin_();
  const department = String((req && req.department) || '').trim();
  if (!department) throw new Error('Department is required.');
  if (getAllDepartments_().indexOf(department) === -1) {
    throw new Error('"' + department + '" is not a department. It must match a DO NOT EDIT! column header exactly.');
  }
  const thresholdNum = Number(req && req.threshold);
  if (!isFinite(thresholdNum) || thresholdNum <= 0 || thresholdNum > 100) {
    throw new Error('Threshold must be a number between 1 and 100.');
  }
  const extras = String((req && req.extraRecipients) || '').split(',')
    .map(function (s) { return s.trim(); }).filter(Boolean);
  const bad = extras.filter(function (e) { return !acIsValidEmail_(e); });
  if (bad.length) throw new Error('Invalid extra-recipient email(s): ' + bad.join(', '));
  const rec = {
    department: department, thresholdRaw: String(thresholdNum), extraRecipients: extras,
    active: !(req && req.active === false), notes: String((req && req.notes) || '').trim().slice(0, 500),
    skipDatesRaw: String((req && req.skipDates) || '').trim().slice(0, 500),
  };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  try {
    if (typeof getConfigSource_ === 'function' && getConfigSource_() === 'neon') neonUpsertAlertConfigRow_(rec);
    else sheetUpsertAlertConfigRow_(rec);
    Logger.log('saveAlertConfigRow: %s by %s', department, Session.getActiveUser().getEmail());
  } finally { lock.releaseLock(); }
  // Return the re-read section so the client re-renders the config table in
  // place. Computed AFTER the lock is released: it is a read, and holding the
  // lock across it would serialize every admin's save behind another's
  // re-read for no benefit.
  return alertSectionResult_({ saved: true });
}

function sheetUpsertAlertConfigRow_(rec) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ALERT_CONFIG);
  if (!sheet) throw new Error('Alert Config sheet missing -- run setup().');
  // A-4: the department is a validated roster header and the threshold a
  // validated number; the recipients, notes and skip-dates are admin free
  // text and go through sheetSafeCell_ like every other config writer.
  const row = [rec.department, rec.thresholdRaw, sheetSafeCell_((rec.extraRecipients || []).join(', ')),
               rec.active ? 'TRUE' : 'FALSE', sheetSafeCell_(rec.notes || ''), sheetSafeCell_(rec.skipDatesRaw || '')];
  const lastRow = sheet.getLastRow();
  let found = -1;
  if (lastRow >= 2) {
    const col = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < col.length; i++) {
      if (String(col[i][0] || '').trim().toLowerCase() === rec.department.toLowerCase()) { found = i + 2; break; }
    }
  }
  // SIG-1: the Skip Dates cell is plain text BEFORE the value lands, or a
  // single date is coerced to a Date. Only the row being written is formatted
  // -- never the whole column, whose other cells may already hold Dates.
  // (appendRow cannot be formatted first, so a new row is written in place.)
  const target = found > 0 ? found : lastRow + 1;
  if (target > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), target - sheet.getMaxRows());
  sheet.getRange(target, 6, 1, 1).setNumberFormat('@');
  sheet.getRange(target, 1, 1, 6).setValues([row]);
}

function removeAlertConfigRow(req) {
  assertAdmin_();
  const department = String((req && req.department) || '').trim();
  if (!department) throw new Error('Department is required.');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  let removed = 0;
  try {
    if (typeof getConfigSource_ === 'function' && getConfigSource_() === 'neon') removed = neonRemoveAlertConfigRow_(department);
    else removed = sheetRemoveAlertConfigRow_(department);
    Logger.log('removeAlertConfigRow: removed %s row(s) for %s by %s', removed, department, Session.getActiveUser().getEmail());
  } finally { lock.releaseLock(); }
  return alertSectionResult_({ removed: removed });
}

/**
 * Attaches the re-read config section to a write path's result. The re-read is
 * a CONVENIENCE, never the write's contract: if it throws, the write still
 * succeeded, so the caller gets its outcome plus `sectionStale: true` and the
 * client falls back to a full reload rather than rendering a lie.
 */
function alertSectionResult_(base) {
  const out = base || {};
  try {
    const section = alertConfigSection_();
    out.config = section.config;
    out.drift = section.drift;
    out.departments = section.departments;
    out.managerLayer = section.managerLayer;
    out.reasonRules = section.reasonRules;
  } catch (e) {
    Logger.log('alertSectionResult_: section re-read failed: %s', e);
    out.sectionStale = true;
  }
  return out;
}

function sheetRemoveAlertConfigRow_(department) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ALERT_CONFIG);
  if (!sheet || sheet.getLastRow() < 2) return 0;
  const col = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  let removed = 0;
  for (let i = col.length - 1; i >= 0; i--) {
    if (String(col[i][0] || '').trim().toLowerCase() === department.toLowerCase()) { sheet.deleteRow(i + 2); removed++; }
  }
  return removed;
}

function neonRemoveAlertConfigRow_(department) {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) throw new Error('Neon unreachable -- alert_config delete skipped.');
  let n = 0;
  try {
    ensureAlertConfigTable_(conn);
    const st = conn.prepareStatement('DELETE FROM alert_config WHERE lower(department)=lower(?)');
    st.setString(1, department);
    n = st.executeUpdate() || 0;
    st.close();
  } finally { try { conn.close(); } catch (e) {} }
  return n;
}

// parseSkipDateRanges_ / isDateInSkipRanges_ moved to Util.gs (S5: the
// COMPANY_HOLIDAYS source shares the same grammar + helpers).

/**
 * Appends a result row to the Alert Log sheet. Tail-only --
 * never overwrites or rewrites existing rows. The sheet is
 * idempotently created by setup_().
 */
function appendAlertLog_(rec, triggeredBy, dateChecked) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ALERT_LOG);
  if (!sheet) return;
  sheet.appendRow([
    new Date(),
    rec.department,
    dateChecked,
    rec.threshold,
    rec.answerRate == null ? '' : rec.answerRate,
    rec.status === 'sent' ? 'TRUE' : 'FALSE',
    // A-4: recipients come from config free text, triggeredBy carries the
    // previewing admin's email, notes carry error text -- all neutralized.
    sheetSafeCell_((rec.recipients || []).join(', ')),
    sheetSafeCell_(triggeredBy || ''),
    sheetSafeCell_(rec.notes || ''),
    rec.status,
  ]);
}

/**
 * E10 threshold-drift summary. For each dept in `config`, reads the
 * most-recent DRIFT_LOOKBACK_ENTRIES daily-trigger Alert Log entries
 * and computes the fired-count + mean answer rate. Preview rows
 * (Triggered By starts with `preview:`) and non-trigger callers
 * (manual sends from the UI) are excluded so the signal reflects
 * the real automated cadence only.
 *
 * Severity classifier:
 *   chronic - fired/total >= DRIFT_CHRONIC_FIRE_RATIO. The threshold
 *             is firing nearly every day; either the dept is
 *             sustainedly under-performing and the alert is just
 *             noise, or the threshold is set too high. Either way
 *             the admin should look.
 *   lenient - fired === 0 AND meanRate (from above-threshold rows) >
 *             threshold + DRIFT_LENIENT_HEADROOM_PTS. The threshold
 *             is so far below actual performance that it will never
 *             catch a real degradation. Informational, not urgent.
 *   ok      - everything else; renders neutral.
 *   cold    - total < DRIFT_MIN_TOTAL_TO_ASSESS. Not enough data to
 *             draw any conclusion; renders as a dash.
 *
 * Returns: { deptName: { fired, total, meanRate (or null), severity } }
 * Best-effort: a failure in the Alert Log read leaves the map empty
 * and the caller renders no drift column. Bounded by
 * DRIFT_LOG_SCAN_CAP so a runaway log doesn't blow the script budget.
 */
function computeThresholdDrift_(config, lookbackEntries) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ALERT_LOG);
  if (!sheet) return {};
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return {};
  const startRow = Math.max(2, lastRow - DRIFT_LOG_SCAN_CAP + 1);
  const rows = sheet.getRange(startRow, 1, lastRow - startRow + 1, 10).getValues();

  // Bucket by dept, taking the last lookbackEntries daily-trigger
  // rows per dept. Iterate newest-first (bottom up) so the per-dept
  // cap stops at the most-recent N.
  const buckets = {};
  const thresholdsByDept = {};
  for (let i = 0; i < config.length; i++) {
    // F4: skip invalid-threshold depts -- their threshold is a placeholder
    // 0, so the lenient/chronic ratios would be meaningless. They surface
    // via the `error` Alert Log row + the modal config-table flag instead.
    if (config[i].invalidThreshold) continue;
    // R8-A5: honor the OPS-9 first-row-wins dedup. Without this, a
    // hand-edited duplicate dept row OVERWROTE the bucket + threshold, so
    // the LAST duplicate's threshold drove the lenient/chronic
    // classification while the run loop, save editor, and modal all use
    // the FIRST row -- the drift chip could brand a dept "lenient" against
    // a threshold the alert engine never evaluates.
    if (config[i].duplicateRow) continue;
    buckets[config[i].department] = { fired: 0, total: 0, rateSum: 0, rateCount: 0 };
    thresholdsByDept[config[i].department] = config[i].threshold;
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const dept = String(r[1] || '');
    const b = buckets[dept];
    if (!b) continue;            // dept not in current config; skip
    if (b.total >= lookbackEntries) continue;
    const triggeredBy = String(r[7] || '');
    if (triggeredBy.indexOf('preview:') === 0) continue;
    if (triggeredBy !== 'daily-trigger') continue;
    const status = String(r[9] || '');
    // F5: only count days the alert actually ASSESSED (had data +
    // recipients, so it genuinely decided fire-vs-not). 'no-data',
    // 'skipped', 'no-recipients', and 'error' aren't assessments and
    // would dilute both the chronic fire-ratio (fired/total) and the
    // DRIFT_MIN_TOTAL_TO_ASSESS gate.
    if (status !== 'sent' && status !== 'above-threshold') continue;
    b.total++;
    if (status === 'sent') b.fired++;
    const rate = r[4];
    if (rate !== '' && rate != null && isFinite(Number(rate))) {
      b.rateSum += Number(rate);
      b.rateCount++;
    }
  }

  // Classify + shape the return.
  const out = {};
  Object.keys(buckets).forEach(function (dept) {
    const b = buckets[dept];
    const meanRate = b.rateCount ? round1_(b.rateSum / b.rateCount) : null;
    let severity = 'ok';
    if (b.total < DRIFT_MIN_TOTAL_TO_ASSESS) {
      severity = 'cold';
    } else if (b.fired / b.total >= DRIFT_CHRONIC_FIRE_RATIO) {
      severity = 'chronic';
    } else if (b.fired === 0 && meanRate != null
            && meanRate >= (thresholdsByDept[dept] + DRIFT_LENIENT_HEADROOM_PTS)) {
      severity = 'lenient';
    }
    out[dept] = {
      fired: b.fired,
      total: b.total,
      meanRate: meanRate,
      severity: severity,
    };
  });
  return out;
}

function readAlertLog_(maxRows) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ALERT_LOG);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const startRow = Math.max(2, lastRow - maxRows + 1);
  const rows = sheet.getRange(startRow, 1, lastRow - startRow + 1, 10).getValues();
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    out.push({
      timestamp: r[0] instanceof Date
        ? Utilities.formatDate(r[0], TZ, 'yyyy-MM-dd HH:mm')
        : String(r[0] || ''),
      department: r[1] || '',
      dateChecked: r[2] || '',
      threshold: r[3] || '',
      answerRate: r[4] === '' ? null : r[4],
      triggered: r[5] === 'TRUE' || r[5] === true,
      recipients: r[6] || '',
      triggeredBy: r[7] || '',
      notes: r[8] || '',
      status: r[9] || '',
    });
  }
  return out;
}

/**
 * Builds + sends the alert email. Subject + body match the
 * legacy intent: dept + date callout, big-number answer-%, a
 * table of per-agent low-performers, and a link back to the
 * dashboard for drilldown.
 */
function sendAlertEmail_(cfgEntry, dateIso, stats, recipientsTo, recipientsCc, opts) {
  // Step 5a: opts.test = the Notifications page's test send -- the SAME email,
  // "[Test]" in the subject and a callout saying who it reached and whether
  // the rule would really have fired.
  const test = !!(opts && opts.test);
  const dept = cfgEntry.department;
  const threshold = cfgEntry.threshold;
  const pct = stats.pct;
  const pctStr = round1_(pct).toFixed(1) + '%';
  const thresholdStr = threshold.toFixed(0) + '%';

  const dashboardUrl = PropertiesService.getScriptProperties()
    .getProperty('DASHBOARD_URL') || '';

  // Round-16 (owner): EmailKit house style. The verdict leads (a warn
  // callout naming the breach), the KPI row carries the tinted answer rate
  // vs the configured threshold, and the low-agent rows carry the volume
  // tally like every other report email.
  const C = EK_C_, sans = EK_SANS_;
  const kpis = '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>'
    + ekKpiTd_('Answer rate', pctStr, {
        tone: pct < threshold ? 'bad' : undefined, subHtml: ekKpiSub_(ekEsc_(thresholdStr + ' alert threshold')),
        pad: 'padding-right:6px;' })
    + ekKpiTd_('Rung', ekFmtInt_(stats.rung), { pad: 'padding:0 3px;' })
    + ekKpiTd_('Answered', ekFmtInt_(stats.answered), { pad: 'padding:0 3px;' })
    + ekKpiTd_('Missed', ekFmtInt_(stats.missed), { pad: 'padding-left:6px;' })
    + '</tr></table>';

  let agentsRow = '';
  if (stats.lowAgents.length) {
    let maxVol = 0;
    stats.lowAgents.forEach(function (a) {
      const v = (Number(a.answered) || 0) + (Number(a.missed) || 0);
      if (v > maxVol) maxVol = v;
    });
    const unit = ekTallyUnit_(maxVol);
    let tbl = ekTheadRow_([
      { label: 'Agent' },
      { label: 'Answered vs missed', pad: '8px' },
      { label: '% Ans', align: 'right' },
    ]);
    stats.lowAgents.forEach(function (a) {
      const tail = '<span style="color:' + C.ink + ';">' + ekFmtInt_(a.answered) + '</span>'
        + '<span style="color:' + C.mut + ';"> / </span>'
        + '<span style="color:' + C.bad + ';">' + ekFmtInt_(a.missed) + '</span>';
      tbl += '<tr>'
        + '<td style="padding:6px 12px;font:12px ' + sans + ';color:' + C.ink + ';border-top:1px solid ' + C.rowline + ';white-space:nowrap;">' + escapeHtmlServer_(a.name) + '</td>'
        + '<td style="padding:6px 8px;border-top:1px solid ' + C.rowline + ';">' + ekTallyHtml_(a.answered, a.missed, unit, { tailHtml: tail }) + '</td>'
        + '<td align="right" style="padding:6px 12px;font:bold 12px ' + sans + ';color:' + C.watch + ';border-top:1px solid ' + C.rowline + ';">' + a.pct.toFixed(1) + '%</td>'
        + '</tr>';
    });
    agentsRow = ekRow_(
      '<div style="font:600 9px ' + sans + ';letter-spacing:0.8px;text-transform:uppercase;color:#8a97a4;padding-bottom:6px;">'
      +   'Agents below ' + ALERT_LOW_AGENT_THRESHOLD + '% on ' + ekEsc_(dateIso) + '</div>'
      + '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid ' + C.line + ';border-radius:10px;border-collapse:separate;overflow:hidden;">'
      + tbl + '</table>'
      + (unit > 1 ? '<div style="font:10px ' + sans + ';color:#9aa6b2;padding:8px 2px 0;">each block &asymp; ' + unit + ' calls</div>' : ''),
      '18px 26px 6px');
  }

  const htmlBody = ekShellHtml_({
    band: { tone: 'warn' },   // R30: uniform banded header
    kicker: 'Call Data · Low answer rate alert',
    title: dept,
    subtitle: dateIso,
    preheader: dept + ' answered ' + pctStr + ' on ' + dateIso + ' — below the ' + thresholdStr + ' threshold.',
    rowsHtml: (test ? ekRow_(ekCalloutHtml_('Test send',
        'Only you received this. On ' + ekEsc_(dateIso) + ' the rule '
        + (pct < threshold ? '<strong>would have fired</strong>' : 'would <strong>not</strong> have fired')
        + ' — managers were not emailed.', 'neutral'), '16px 26px 0') : '')
      + ekRow_(ekCalloutHtml_(pct < threshold ? 'Threshold breached' : 'Above the threshold',
        // EN-7 (broad-scan 2026-10-01): name the denominator the rate actually
        // used -- it said "of rung calls" under ANSWER_RATE_FORMULA=answerable too.
        ekEsc_(dept) + ' answered <strong>' + ekEsc_(pctStr) + '</strong> of '
        + (getAnswerRateFormula_() === 'answerable' ? 'answered-or-missed' : 'rung') + ' calls on '
        + ekEsc_(dateIso) + ' — ' + (pct < threshold ? 'below' : 'at or above') + ' the configured <strong>' + ekEsc_(thresholdStr)
        + '</strong> alert threshold.', pct < threshold ? 'warn' : 'neutral'), '16px 26px 0')
      + ekRow_(kpis)
      + agentsRow,
    ctaUrl: dashboardUrl,
    ctaLabel: 'Open the dashboard',
    footerHtml: 'Sent by the Department Dashboard alert engine. Threshold and recipients are '
      + 'configured in the &ldquo;Alert Config&rdquo; sheet.',
  });

  sendAppEmail_({
    to:       recipientsTo.join(','),
    cc:       (recipientsCc || []).join(','),
    subject:  (test ? '[Test] ' : '') + '[Dashboard Alert] ' + dept + ' answer rate ' + pctStr + ' on ' + dateIso,
    htmlBody: htmlBody,
  });
}

// ── Trigger management ────────────────────────────────────────────
function installAlertTrigger_() {
  // B2/ENG-1 (broad-scan 2026-10-12): a RE-install replaces the daily trigger
  // but KEEPS a pending one-shot readiness retry. It used to go through
  // uninstallAlertTrigger_, which deletes the retry too -- an admin
  // re-installing mid-morning, after a DEFERRED, silently lost that day's
  // alerts (the next morning assesses the next date). An explicit uninstall
  // still removes the retry with the trigger.
  alertsDeleteDailyTriggers_();
  ScriptApp.newTrigger('runDailyAlerts_')
    .timeBased()
    .everyDays(1)
    .atHour(ALERT_DEFAULT_HOUR)
    .create();
}

function uninstallAlertTrigger_() {
  alertsDeleteDailyTriggers_();
  alertsClearRetryTriggers_();   // ENG-3: a pending one-shot retry goes with it
}

/** The daily `runDailyAlerts_` triggers only (never the one-shot retry). */
function alertsDeleteDailyTriggers_() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runDailyAlerts_') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function getAlertTriggerStatus_() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runDailyAlerts_') {
      return { installed: true, hour: ALERT_DEFAULT_HOUR };
    }
  }
  return { installed: false };
}

// ── Tiny helpers ──────────────────────────────────────────────────
// assertAdmin_, round1_, escapeHtmlServer_ moved to Util.gs.
