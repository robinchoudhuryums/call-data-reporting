/**
 * Manager Digest emails.
 *
 * Sheet-driven subscription list ("Digest Config") + two scheduled
 * triggers (daily, weekly) that compute a dept's recent KPIs and
 * email a small HTML summary to each subscriber. Modeled on
 * Alerts.gs: same admin-gated UI controls, similar schema-on-sheet
 * pattern, same install/uninstall trigger lifecycle.
 *
 * Public entries (callable via google.script.run; all admin-only):
 *   getDigestsInit()
 *     -> { config: [{ email, department, cadence, format, active, notes }],
 *          trigger: { daily, weekly, monthly },
 *          spreadsheetUrl }
 *   sendPreviewDigest({ email, department, cadence, format? })
 *     -> { to } (sends one digest to the active admin so they can
 *                 verify what subscribers will receive)
 *   installDigestTriggers()   -> { daily: true, weekly: true, monthly: true }
 *   uninstallDigestTriggers() -> { daily: false, weekly: false, monthly: false }
 *
 * Trigger entry points (called by time-based triggers, never via
 * google.script.run thanks to the trailing underscore):
 *   runDailyDigests_()
 *   runWeeklyDigests_()
 *   runMonthlyDigests_()
 *
 * Date windows:
 *   - Daily digest covers the immediately-preceding BUSINESS day,
 *     skipping weekend runs (Sat/Sun fire returns early; Monday's
 *     digest covers Friday).
 *   - Weekly digest covers Mon-Fri of the prior week, sent Monday
 *     morning.
 *   - Monthly digest covers the prior calendar month, sent on the
 *     1st (ScriptApp onMonthDay trigger).
 *
 * Cadence values in the sheet: 'daily', 'weekly', or 'monthly'
 * (case-insensitive, trimmed). Anything else is treated as inactive.
 *
 * Format values (col F; appended non-destructively like Alert
 * Config's Skip Dates -- pre-E8-style precedent): 'summary' (default;
 * the KPI-tile digest + WoW callout) or 'insights' (the
 * Insights-report digest: team rollup deltas + a per-agent delta
 * table, computed by the SAME computeInsights_ the Insights modal
 * uses, vs a cadence-appropriate prior window -- daily compares to
 * the INV-28 auto-adjacent day, weekly to the previous Mon-Fri,
 * monthly to the previous calendar month).
 */

const DIGEST_DAILY_TRIGGER_HOUR   = 8;   // 8 AM script-TZ
// R31: the DAILY digest's freshness gate. The 8 AM trigger used to send
// whatever the previous business day held at that minute -- and when the
// morning import/DQE build had not landed yet, every subscriber got blank
// KPI tiles beside a "What changed" callout computed from the surrounding
// two weeks (the two read different windows). The daily attempt now checks
// that the DQE data for the window day EXISTS; if not, it records DEFERRED,
// schedules a ONE-SHOT retry in DIGEST_DAILY_RETRY_MINUTES, and repeats until
// DIGEST_DAILY_CUTOFF_HOUR, when it sends anyway with an explicit
// "data not yet available" callout so an empty digest says why. The
// installed trigger is unchanged (no reinstall), the run-claim marker still
// owns dedup, and weekly/monthly are untouched (their windows are closed
// weeks/months). Manual previews always send (the callout shows if stale).
const DIGEST_DAILY_CUTOFF_HOUR    = 12;  // noon script-TZ: send regardless
const DIGEST_DAILY_RETRY_MINUTES  = 60;
const DIGEST_WEEKLY_TRIGGER_HOUR  = 8;
const DIGEST_MONTHLY_TRIGGER_HOUR = 8;   // 1st of the month, 8 AM

// ENG-5 (broad-scan 2026-09-23): every outcome write goes through here so the
// result carries a machine-readable timestamp (DIGEST_LAST_<cadence>) next to
// its human text. The Health row ages it against the cadence's allowance and
// compares it to DIGEST_STARTED_<cadence> -- a started send with no later
// outcome is the 6-minute-kill signature, which used to stay green on the
// previous run's "ok".
function digestRecordResult_(props, cadence, text) {
  props.setProperty('DIGEST_LAST_RESULT_' + cadence, text);
  props.setProperty('DIGEST_LAST_' + cadence, new Date().toISOString());
}

function getDigestsInit() {
  assertAdmin_();
  // O-2: last per-cadence run outcome (see sendDigestsForCadence_'s
  // DIGEST_LAST_RESULT_* records). Best-effort; '' when never run.
  let lastResults = { daily: '', weekly: '', monthly: '' };
  try {
    const p = PropertiesService.getScriptProperties();
    lastResults = {
      daily:   p.getProperty('DIGEST_LAST_RESULT_daily')   || '',
      weekly:  p.getProperty('DIGEST_LAST_RESULT_weekly')  || '',
      monthly: p.getProperty('DIGEST_LAST_RESULT_monthly') || '',
    };
  } catch (e) { /* best-effort */ }
  return {
    config:         readDigestConfig_(),
    trigger:        getDigestTriggerStatus_(),
    lastResults:    lastResults,
    spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/' + getSpreadsheetId_() + '/edit',
  };
}

/**
 * Sends a one-shot preview digest to the active admin (NOT to the
 * subscriber's address). Lets the admin verify what a subscriber
 * will see. The supplied email/department/cadence describe the
 * digest content; the recipient is always the admin.
 */
function sendPreviewDigest(req) {
  assertAdmin_();
  const dept = String((req && req.department) || '').trim();
  if (!dept) throw new Error('Department is required.');
  if (getAllDepartments_().indexOf(dept) === -1) {
    throw new Error('Unknown department: ' + dept);
  }
  const cadence = normalizeCadence_(String((req && req.cadence) || 'daily'));
  if (!cadence) throw new Error('Cadence must be "daily", "weekly", or "monthly".');
  const format = normalizeFormat_(String((req && req.format) || 'summary'));

  const window = digestWindowFor_(cadence, new Date());
  if (!window) throw new Error('No window available for cadence ' + cadence);

  const adminEmail = Session.getActiveUser().getEmail();
  // S2A-5: a preview ran no freshness check, so one sent before the morning
  // import showed empty tiles plus the R32 "No calls recorded -- the roster or
  // queue mapping may need a look" note: it blamed the roster for a missing
  // import. Apply the scheduled send's own gate (the window's last BUSINESS
  // day must have landed, O-2) and carry the same stale callout.
  let staleLatest;
  try {
    const latest = digestLatestDqeIso_();
    if (!digestDayLanded_(lastBusinessDayOnOrBeforeIso_(window.toIso), latest)) staleLatest = latest || '';
  } catch (fe) { /* unknown freshness: preview as before */ }
  sendDigestEmail_({
    to:         adminEmail,
    dept:       dept,
    cadence:    cadence,
    format:     format,
    fromIso:    window.fromIso,
    toIso:      window.toIso,
    isPreview:  true,
    previewFor: String((req && req.email) || ''),
    staleLatest: staleLatest,
  });
  return { to: adminEmail };
}

function installDigestTriggers() {
  assertAdmin_();
  // B2/ENG-1: a re-install keeps any pending one-shot readiness retry (see
  // installAlertTrigger_); only an explicit uninstall removes it.
  digestDeleteCadenceTriggers_();
  ScriptApp.newTrigger('runDailyDigests_')
    .timeBased().everyDays(1).atHour(DIGEST_DAILY_TRIGGER_HOUR).create();
  ScriptApp.newTrigger('runWeeklyDigests_')
    .timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(DIGEST_WEEKLY_TRIGGER_HOUR).create();
  ScriptApp.newTrigger('runMonthlyDigests_')
    .timeBased().onMonthDay(1).atHour(DIGEST_MONTHLY_TRIGGER_HOUR).create();
  return logStatusReturn_(getDigestTriggerStatus_());
}

function uninstallDigestTriggers() {
  assertAdmin_();
  uninstallDigestTriggers_();
  return logStatusReturn_(getDigestTriggerStatus_());
}

// -- Trigger entry points (underscore = not RPC-callable) ----------

function runDailyDigests_()   { digestGatedAttempt_('daily',   new Date(), 'trigger'); }
function runWeeklyDigests_()  { digestGatedAttempt_('weekly',  new Date(), 'trigger'); }
function runMonthlyDigests_() { digestGatedAttempt_('monthly', new Date(), 'trigger'); }

/** R31/R32: the one-shot retries the gate schedules (one handler per cadence). */
function runDailyDigestRetry_()   { digestRetry_('daily'); }
function runWeeklyDigestRetry_()  { digestRetry_('weekly'); }
function runMonthlyDigestRetry_() { digestRetry_('monthly'); }
function digestRetry_(cadence) {
  digestClearRetryTriggers_(cadence);
  digestGatedAttempt_(cadence, new Date(), 'retry');
}
var DIGEST_RETRY_HANDLERS_ = Object.freeze({
  daily: 'runDailyDigestRetry_', weekly: 'runWeeklyDigestRetry_', monthly: 'runMonthlyDigestRetry_',
});

/**
 * R31. PURE decision for one gated attempt.
 *   'done'       -- this window was already sent (run-claim marker)
 *   'send'       -- the window day's DQE data exists
 *   'defer'      -- not yet, and it is before the cutoff: retry later
 *   'send-stale' -- not yet, but the cutoff has passed: send with the callout
 */
function digestDailyDecision_(hour, fresh, alreadySent, cutoffHour) {
  if (alreadySent) return 'done';
  if (fresh) return 'send';
  const cutoff = (cutoffHour == null) ? DIGEST_DAILY_CUTOFF_HOUR : cutoffHour;
  return hour >= cutoff ? 'send-stale' : 'defer';
}

/**
 * R31. Trigger-safe (no Session user) latest DQE date on the ACTIVE read
 * source: Neon MAX(call_date) when DQE_READ_SOURCE=neon, else the memoized
 * sheet bounds scan. '' when unknown -- which the gate treats as NOT fresh.
 */
function digestLatestDqeIso_() {
  try {
    const src = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
    if (src === 'neon' && typeof neonGetMaxDqeDate_ === 'function') {
      const iso = neonGetMaxDqeDate_();
      if (iso) return String(iso);
    }
    if (typeof sheetScanDqeDateBounds_ === 'function') {
      const b = sheetScanDqeDateBounds_();
      if (b && b.max) return String(b.max);
    }
  } catch (e) {
    Logger.log('digestLatestDqeIso_ failed: %s', e);
  }
  return '';
}

/**
 * EGC-3 (cycle 262, scan F16). Has the EXPECTED day landed? `latest` is the
 * newest DQE date. Newer than the day is not proof: one failed or skipped
 * import followed by a good one leaves a hole, and the digest then sent zeros
 * for that day, blamed the roster for them and recorded `ok`. So when a later
 * date exists the day itself is looked up, on the source the digest will read
 * (Neon, else the sheet -- the LM2 rule). An unreadable check keeps the old
 * answer (the date test alone) rather than holding a digest back.
 */
function digestDayLanded_(expectedIso, latest) {
  if (!latest || latest < expectedIso) return false;
  if (latest === expectedIso) return true;
  if (typeof sheetFetchDqeRows_ !== 'function') return true;
  try {
    let rows = null;
    if (typeof getDqeReadSource_ === 'function' && getDqeReadSource_() === 'neon' && typeof neonFetchDqeRows_ === 'function') {
      const neon = neonFetchDqeRows_(expectedIso, expectedIso);
      if (neonDqeRowsUsable_(neon)) rows = neon;
    }
    if (!rows) rows = sheetFetchDqeRows_(expectedIso, expectedIso);
    return (rows || []).length > 0;
  } catch (e) {
    Logger.log('digestDayLanded_(%s): lookup failed (%s) -- judging by the latest date alone.', expectedIso, (e && e.message) || e);
    return true;
  }
}

/** R31. The daily attempt (name kept for readers/tests; see digestGatedAttempt_). */
function digestDailyAttempt_(now, source) {
  return digestGatedAttempt_('daily', now, source);
}

/**
 * R31 (daily) / R32 (every cadence). One gated attempt, trigger or retry.
 * Never throws to the runner.
 *
 * The daily cadence keeps its F-6/S5 weekend + holiday skips (the next
 * weekday's run covers the previous business day). B-6 / WKE-1: weekly and
 * monthly fire only on Monday / the 1st, so a SKIPPED run has no later run to
 * cover it -- on a weekend or holiday they are HELD to the next working day
 * instead (owner 2026-12-29), where the same window still resolves: any day
 * of that week / month names the prior one. The freshness gate applies
 * to all three: the window's last day must exist on the DQE read source, or
 * the attempt defers (one-shot retry, +60 min) until the noon cutoff, then
 * sends with the data-not-available note. A weekly run before a late
 * Friday build, or a monthly run on the 1st before the month-end build, is
 * exactly the daily blank-tiles shape and gets the same treatment.
 */
function digestGatedAttempt_(cadence, now, source) {
  try {
    if (cadence === 'daily') {
      const dow = now.getDay();   // 0=Sun, 6=Sat
      if (dow === 0 || dow === 6) {
        Logger.log('runDailyDigests_: weekend run -- skipping.');
        return { decision: 'skip-weekend' };
      }
      const todayIso = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
      if (isCompanyHoliday_(todayIso)) {
        Logger.log('runDailyDigests_: company holiday (' + todayIso + ') -- skipping.');
        return { decision: 'skip-holiday' };
      }
    }
    const window = digestWindowFor_(cadence, now);
    if (!window) return { decision: 'no-window' };
    const props = PropertiesService.getScriptProperties();
    const alreadySent = props.getProperty('DIGEST_RUN_MARKER_' + cadence) === window.toIso;
    if (cadence !== 'daily' && !alreadySent && isNonWorkingDay_(now)) {
      const heldTo = holdRunUntilWorkingDay_(DIGEST_RETRY_HANDLERS_[cadence],
        cadence === 'weekly' ? DIGEST_WEEKLY_TRIGGER_HOUR : DIGEST_MONTHLY_TRIGGER_HOUR, now);
      if (heldTo) {
        digestRecordResult_(props, cadence, 'HELD ' + window.toIso + ': a weekend or company holiday -- sends on '
          + heldTo + '. At ' + now);
        return { decision: 'held', until: heldTo };
      }
    }
    const hour = Number(Utilities.formatDate(now, TZ, 'H')) || 0;
    const latest = digestLatestDqeIso_();
    // O-2 (broad-scan 2026-09-17): a window is complete once the LAST
    // BUSINESS day's data landed -- a month ending on a Saturday, or a week
    // ending on a Friday holiday, has no DQE rows for its calendar end date
    // (a zero-activity day writes none), so comparing against toIso deferred
    // all morning and then sent a "data not yet available" stale copy of a
    // complete window (next: Mon 2026-11-02 for October; Christmas 2026 is
    // a Friday).
    const expectedIso = lastBusinessDayOnOrBeforeIso_(window.toIso);
    const fresh = digestDayLanded_(expectedIso, latest);   // EGC-3
    const hole = !fresh && !!latest && latest > expectedIso;
    const decision = digestDailyDecision_(hour, fresh, alreadySent);
    Logger.log('digestGatedAttempt_(%s, %s): window=%s..%s latestDqe=%s hour=%s -> %s',
      cadence, source, window.fromIso, window.toIso, latest || '(none)', hour, decision);
    if (decision === 'done') { digestClearRetryTriggers_(cadence); return { decision: decision }; }
    if (decision === 'defer') {
      const hhmm = Utilities.formatDate(now, TZ, 'HH:mm');
      const scheduled = digestScheduleRetry_(cadence);
      if (scheduled) {
        try {
          digestRecordResult_(props, cadence,
            'DEFERRED ' + window.toIso + ': ' + (hole
              ? 'there is no DQE data for ' + expectedIso + ', although later days have landed (through ' + latest + ') at ' + hhmm
                + ' -- re-import that day; retrying in '
              : 'DQE data is through ' + (latest || '(none)')
                + ' at ' + hhmm + ' -- the import has not landed yet; retrying in ')
            + DIGEST_DAILY_RETRY_MINUTES + ' min (sends regardless at '
            + DIGEST_DAILY_CUTOFF_HOUR + ':00 with a data-not-available note). At ' + now);
        } catch (pe) { /* best-effort */ }
        return { decision: decision, latest: latest };
      }
      // Could not schedule a retry (scope / trigger quota): deferring would
      // lose the run, so fall through to a stale send now.
      Logger.log('digestGatedAttempt_: retry could not be scheduled -- sending with the stale note now.');
    }
    const sendRes = sendDigestsForCadence_(cadence, fresh
      ? { window: window }
      : { window: window, staleLatest: latest || '' });
    // SF-1 (broad-scan 2026-11-24, scan F5): a run that lost the script lock
    // sent NOTHING, and the next scheduled run assesses the NEXT window -- so
    // it retries this one (the same one-shot handler the freshness gate uses,
    // at most DIGEST_LOCK_RETRY_MAX_ times per window), and only when those
    // run out does it email the admins, naming the re-send they can run.
    if (sendRes && sendRes.outcome === 'skipped-lock') {
      const raw = String(props.getProperty('DIGEST_LOCK_RETRY_' + cadence) || '');
      const n = raw.split('|')[0] === window.toIso ? (parseInt(raw.split('|')[1], 10) || 0) : 0;
      if (n < DIGEST_LOCK_RETRY_MAX_ && digestScheduleRetry_(cadence)) {
        props.setProperty('DIGEST_LOCK_RETRY_' + cadence, window.toIso + '|' + (n + 1));
        digestRecordResult_(props, cadence, 'SKIPPED-LOCK ' + window.toIso + ': another run held the script lock -- '
          + 'retrying in ' + DIGEST_DAILY_RETRY_MINUTES + ' min (retry ' + (n + 1) + ' of ' + DIGEST_LOCK_RETRY_MAX_ + '). At ' + now);
        return { decision: 'retry-lock', latest: latest };
      }
      props.deleteProperty('DIGEST_LOCK_RETRY_' + cadence);
      digestClearRetryTriggers_(cadence);
      digestRecordResult_(props, cadence, 'SKIPPED-LOCK ' + window.toIso + ': another run held the script lock'
        + (n ? ' on ' + (n + 1) + ' tries' : '') + ' -- NO ' + cadence + ' digests went out for this window; run '
        + digestResendFnName_(cadence) + '() from the editor. At ' + now);
      notifyDigestFailure_(cadence, new Error('script lock contention -- the ' + cadence + ' digests for the window ending '
        + window.toIso + ' were skipped' + (n ? ' on ' + (n + 1) + ' tries' : '') + ' (another run held the lock). Run '
        + digestResendFnName_(cadence) + '() from the editor to send them.'));
      return { decision: 'skipped-lock', latest: latest };
    }
    props.deleteProperty('DIGEST_LOCK_RETRY_' + cadence);
    digestClearRetryTriggers_(cadence);
    return { decision: fresh ? 'send' : 'send-stale', latest: latest };
  } catch (e) {
    Logger.log('digestGatedAttempt_(%s) failed: %s', cadence, e);
    // EN-4 (broad-scan 2026-10-01): a throw recorded NOTHING, so the previous
    // run's "ok" stayed in DIGEST_LAST_RESULT_<cadence> and the Health page's
    // out-digest row read green until STALE (4 / 9 / 35 days) while that
    // window's digests were never sent. Record it, like Alerts' FAILED (threw).
    try {
      digestRecordResult_(PropertiesService.getScriptProperties(), cadence,
        'FAILED (threw): ' + ((e && e.message) ? e.message : String(e))
        + ' -- no ' + cadence + ' digests sent; run ' + digestResendFnName_(cadence)
        + '() from the editor before the next scheduled run. At ' + now);
    } catch (pe) { /* best-effort */ }
    notifyDigestFailure_(cadence, e);
    return { decision: 'error' };
  }
}

// SF-1: how many times a run that lost the script lock retries its window.
var DIGEST_LOCK_RETRY_MAX_ = 2;

/** SF-1: the editor-runnable re-send for a cadence (no arguments, admin-gated). */
function digestResendFnName_(cadence) {
  return cadence === 'weekly' ? 'resendWeeklyDigests' : (cadence === 'monthly' ? 'resendMonthlyDigests' : 'resendDailyDigests');
}

/**
 * SF-1 (broad-scan 2026-11-24, scan F5): the RECOVERY the digest messages
 * name. Every earlier message pointed at `_` functions (runDailyDigests_,
 * sendDigestsForCadence_) that the editor's Run menu hides, so a lost window
 * needed a hand-written wrapper. These three take no arguments, so the Run
 * menu can start them; resendDigests(req) is the scriptable form.
 * Admin-gated. Re-send-safe:
 *   - a window nobody received (no run-claim marker: skipped, failed, threw)
 *     goes out normally -- to every subscriber, claiming the marker;
 *   - a window already claimed goes ONLY to the recipients its run recorded
 *     as failed (DIGEST_FAILED_<cadence>);
 *   - a claimed window with no recorded failures is refused (it went out, or
 *     the run was killed mid-send and who received it is not known) unless
 *     req.force -- then everyone gets it again.
 * req = { cadence, fromIso?, toIso?, force?, emails? } -- the window defaults to
 * the cadence's latest (the one this morning's trigger assessed). G2 (cycle 261
 * E3): `emails` re-sends to those subscribers only, whatever the window's state
 * -- each must be an ACTIVE subscriber of that cadence (a typed stranger is
 * refused, never emailed); the marker is not touched (a manual send).
 */
function resendDailyDigests()   { return resendDigests({ cadence: 'daily' }); }
function resendWeeklyDigests()  { return resendDigests({ cadence: 'weekly' }); }
function resendMonthlyDigests() { return resendDigests({ cadence: 'monthly' }); }
function resendDigests(req) {
  assertAdmin_();
  req = req || {};
  const cadence = normalizeCadence_(req.cadence);
  if (!cadence) throw new Error('cadence must be daily, weekly or monthly.');
  let window = null;
  if (req.fromIso || req.toIso) {
    if (!isIsoDate_(String(req.fromIso || '')) || !isIsoDate_(String(req.toIso || '')) || req.fromIso > req.toIso) {
      throw new Error('fromIso / toIso must be YYYY-MM-DD, from on or before to.');
    }
    window = { fromIso: String(req.fromIso), toIso: String(req.toIso) };
  } else {
    window = digestWindowFor_(cadence, new Date());
  }
  if (!window) throw new Error('No ' + cadence + ' window to send.');
  const props = PropertiesService.getScriptProperties();
  const claimed = props.getProperty('DIGEST_RUN_MARKER_' + cadence) === window.toIso;
  let failed = null;
  try { failed = JSON.parse(props.getProperty('DIGEST_FAILED_' + cadence) || 'null'); } catch (e) { failed = null; }
  let mode, res;
  const chosen = Array.isArray(req.emails)
    ? req.emails.map(function (e) { return String(e || '').trim().toLowerCase(); }).filter(Boolean) : [];
  if (chosen.length) {
    const subs = {};
    (readDigestConfig_() || []).forEach(function (e) {
      if (e.active && e.cadence === cadence && !e.duplicateRow) subs[String(e.email).trim().toLowerCase()] = true;
    });
    const strangers = chosen.filter(function (e) { return !subs[e]; });
    if (strangers.length) throw new Error('Not an active ' + cadence + ' digest subscriber: ' + strangers.join(', ') + '.');
  }
  if (chosen.length) {
    mode = chosen.length + ' chosen recipient(s)';
    res = sendDigestsForCadence_(cadence, { window: window, manual: true, onlyEmails: chosen });
  } else if (!claimed) {
    mode = 'whole window';
    res = sendDigestsForCadence_(cadence, { window: window });
  } else if (failed && failed.toIso === window.toIso && failed.emails && failed.emails.length) {
    mode = 'the ' + failed.emails.length + ' recipient(s) the run recorded as failed';
    res = sendDigestsForCadence_(cadence, { window: window, manual: true, onlyEmails: failed.emails });
  } else if (req.force === true) {
    mode = 'everyone again (force)';
    res = sendDigestsForCadence_(cadence, { window: window, manual: true });
  } else {
    const msg = 'The ' + cadence + ' digests for ' + window.fromIso + ' to ' + window.toIso + ' were already sent and no '
      + 'recipient is recorded as failed, so nothing was re-sent. If a run was cut off mid-send, run '
      + 'resendDigests({ cadence: \'' + cadence + '\', force: true }) to send everyone a copy again.';
    Logger.log(msg);
    return { cadence: cadence, window: window, sent: 0, attempted: 0, message: msg };
  }
  const out = { cadence: cadence, window: window, mode: mode,
                outcome: res && res.outcome, attempted: (res && res.attempted) || 0, sent: (res && res.sent) || 0,
                failures: (res && res.failures || []).length };
  out.message = res && res.outcome === 'skipped-lock'
    ? 'Another run held the script lock -- nothing was sent. Try again in a minute.'
    : 'Re-sent the ' + cadence + ' digests for ' + window.fromIso + ' to ' + window.toIso + ' (' + mode + '): '
      + out.sent + ' of ' + out.attempted + ' sent' + (out.failures ? ', ' + out.failures + ' failed (see the admin email)' : '') + '.';
  Logger.log(out.message);
  return out;
}

/** R31. Schedules ONE retry attempt for the cadence; true on success. Best-effort. */
function digestScheduleRetry_(cadence) {
  cadence = cadence || 'daily';
  try {
    digestClearRetryTriggers_(cadence);
    ScriptApp.newTrigger(DIGEST_RETRY_HANDLERS_[cadence])
      .timeBased().after(DIGEST_DAILY_RETRY_MINUTES * 60 * 1000).create();
    return true;
  } catch (e) {
    Logger.log('digestScheduleRetry_(%s) failed: %s', cadence, e);
    return false;
  }
}

/** R31. Deletes pending retry triggers -- one cadence's, or all when omitted. */
function digestClearRetryTriggers_(cadence) {
  try {
    const names = cadence ? [DIGEST_RETRY_HANDLERS_[cadence]]
      : Object.keys(DIGEST_RETRY_HANDLERS_).map(function (k) { return DIGEST_RETRY_HANDLERS_[k]; });
    const triggers = ScriptApp.getProjectTriggers();
    for (let i = 0; i < triggers.length; i++) {
      if (names.indexOf(triggers[i].getHandlerFunction()) !== -1) {
        ScriptApp.deleteTrigger(triggers[i]);
      }
    }
  } catch (e) { /* scope not consented / none pending */ }
}

// -- Engine --------------------------------------------------------

function sendDigestsForCadence_(cadence, runOpts) {
  runOpts = runOpts || {};
  // F4: serialize so a duplicate/overlapping trigger for the SAME cadence can't
  // double-send digests. Different cadences target disjoint subscriber rows
  // (filtered by entry.cadence), so cross-cadence runs never duplicate; a
  // same-cadence double-fire would duplicate every email. On contention, skip
  // quietly -- the other run is doing the work -- since a missed run is
  // recoverable but a duplicate manager blast is not. Same project-wide script
  // lock as the alert send path / OrphanFix / DeptConfig.
  //
  // OPS-2: the lock is held only long enough to CLAIM the run -- a
  // per-(cadence, window) marker in Script Properties -- and is RELEASED
  // before the sends. An insights-format subscriber costs a full uncached
  // computeInsights_ per email, so the old hold-across-sends kept the
  // shared project lock busy for minutes and could bump the 8 AM alerts
  // run (both triggers land randomly inside the same hour) off its 15s
  // tryLock, dropping that day's alerts. Duplicate-run protection now
  // rides the marker: a second same-window run sees it and skips. A run
  // that dies mid-sends leaves the marker set (no auto-retry) -- same
  // loss as the old timeout-mid-sends, and the failure email still fires.
  var digestLock = LockService.getScriptLock();
  if (!digestLock.tryLock(15000)) {
    Logger.log('sendDigestsForCadence_(%s): another run holds the script lock — skipping.', cadence);
    // F-49: a whole cadence's digests are dropped here (e.g. a long admin
    // write; the alerts run no longer holds the lock across its sends since
    // EN-2, broad-scan 2026-10-01) -- notify the
    // admins so the "digest didn't arrive -> check admin inbox" runbook
    // (Operator State #12d) actually finds something.
    // O-5 (broad-scan 2026-09-17): ALSO record it -- the previous day's
    // "ok" stayed in DIGEST_LAST_RESULT_<cadence> (the modal's "Last runs"
    // line and, since O-5, the Health page) while nothing went out.
    // SF-1 (broad-scan 2026-11-24, scan F5): the caller decides what a skip
    // means -- the gated attempt schedules a retry (and emails the admins only
    // once its retries run out); a manual re-send says so to the operator.
    // It used to notify and return as if it had sent, so nothing retried and
    // the window was lost.
    try {
      digestRecordResult_(PropertiesService.getScriptProperties(), cadence,
        'SKIPPED-LOCK: ' + cadence + ' digests skipped -- another run held the script lock. At ' + new Date());
    } catch (e) { /* best-effort */ }
    return { outcome: 'skipped-lock', attempted: 0, sent: 0, failures: [] };
  }
  var cfg, window;
  var cfgFellBack = false;   // RUN-5
  try {
    DIGEST_CONFIG_FELL_BACK_ = false;
    cfg = readDigestConfig_();
    cfgFellBack = DIGEST_CONFIG_FELL_BACK_ === true;
    // R31: the daily gate decided freshness for ONE window and hands it in,
    // so the send can never drift onto a different day than the one it
    // checked; every other caller resolves the window from the clock.
    window = (runOpts.window && runOpts.window.toIso) ? runOpts.window
      : digestWindowFor_(cadence, new Date());
    if (!window) return { outcome: 'no-window', attempted: 0, sent: 0, failures: [] };
    var props = PropertiesService.getScriptProperties();
    var markerKey = 'DIGEST_RUN_MARKER_' + cadence;
    // SF-1: a MANUAL re-send (resendDigests) to named recipients neither reads
    // nor writes the run-claim marker -- it repairs a window the marker
    // already holds, and must not clear it for the recipients who got theirs.
    if (!runOpts.manual) {
      if (props.getProperty(markerKey) === window.toIso) {
        Logger.log('sendDigestsForCadence_(%s): window ending %s already sent — skipping duplicate run.',
                   cadence, window.toIso);
        return { outcome: 'already-sent', attempted: 0, sent: 0, failures: [], window: window };
      }
      props.setProperty(markerKey, window.toIso);
    }
    // ENG-5: stamp the send's START. The outcome below is recorded only after
    // every recipient; a run killed mid-send at the 6-minute ceiling skips it,
    // so the Health row compares this stamp to DIGEST_LAST_<cadence>.
    props.setProperty('DIGEST_STARTED_' + cadence, new Date().toISOString());
  } finally {
    digestLock.releaseLock();
  }

  // Sends run UNLOCKED from here (the marker above owns dedup).
  // O-3: resolve the real dept headers ONCE so a Digest Config row whose
  // Department matches no DO NOT EDIT! header (typo, or the header was
  // renamed after the row was saved) is surfaced as a failure instead of
  // silently sending an all-zero digest forever. Best-effort: if the roster
  // read itself fails, skip the validation (old behavior) rather than
  // blocking every digest.
  let knownDeptSet = null;
  try {
    knownDeptSet = {};
    getAllDepartments_().forEach(function (d) { knownDeptSet[d] = true; });
    if (!Object.keys(knownDeptSet).length) knownDeptSet = null;
  } catch (deptErr) { knownDeptSet = null; }

  const failures = [];
  let attempted = 0;
  let sent = 0;
  const only = runOpts.onlyEmails ? runOpts.onlyEmails.map(function (e) { return String(e).trim().toLowerCase(); }) : null;
  cfg.forEach(function (entry) {
    if (!entry.active) return;
    if (entry.cadence !== cadence) return;
    if (only && only.indexOf(String(entry.email).trim().toLowerCase()) === -1) return;   // SF-1
    // O-4: hand-edited duplicate (email, dept) rows are first-row-wins --
    // the flagged later copy must not double-send.
    if (entry.duplicateRow) {
      Logger.log('sendDigestsForCadence_(%s): skipping duplicate row for %s / %s.',
        cadence, entry.email, entry.department);
      return;
    }
    if (knownDeptSet && !knownDeptSet[entry.department]) {
      failures.push({
        email: entry.email, dept: entry.department,
        error: 'Department "' + entry.department + '" matches no roster (DO NOT EDIT!) header '
             + '-- renamed or typo? Digest NOT sent (it would be all-zero). Fix the row '
             + 'to match the header exactly (case-sensitive).',
      });
      return;
    }
    attempted++;
    try {
      sendDigestEmail_({
        to:        entry.email,
        dept:      entry.department,
        cadence:   cadence,
        format:    entry.format,
        fromIso:   window.fromIso,
        toIso:     window.toIso,
        isPreview: false,
        staleLatest: runOpts.staleLatest,   // R31: cutoff send without the day's data
      });
      sent++;
    } catch (e) {
      // Per-subscriber failure shouldn't stop the rest. The outer
      // catch in runDaily/Weekly/MonthlyDigests_ only fires on
      // cfg-read / window-compute style failures.
      const msg = (e && e.message) ? e.message : String(e);
      Logger.log('sendDigestEmail_ failed for %s: %s', entry.email, msg);
      failures.push({ email: entry.email, dept: entry.department, error: msg });
    }
  });
  // O-2: the run-claim marker is armed BEFORE the sends (concurrency dedup),
  // which previously made a TOTAL failure unrecoverable for the day -- every
  // send failing (e.g. mail quota exhausted) left the marker set, so a
  // same-day manual re-run silently no-op'd and nothing said why. When
  // recipients were attempted and ZERO went out, clear the marker so a
  // retry/manual re-run can deliver (nobody received anything, so a retry
  // can't duplicate). Partial success keeps the marker -- the recipients who
  // got theirs must not be re-blasted. The last outcome is also recorded per
  // cadence so the operator can see it without spelunking logs.
  try {
    const propsOut = PropertiesService.getScriptProperties();
    // SF-1: remember who did NOT get this window's digest, so a re-send can
    // reach exactly them (resendDigests) instead of re-blasting everyone.
    const failedKey = 'DIGEST_FAILED_' + cadence;
    const failedEmails = failures.map(function (f) { return f.email; });
    if (failedEmails.length && (runOpts.manual || sent > 0)) {
      propsOut.setProperty(failedKey, JSON.stringify({ toIso: window.toIso, emails: failedEmails }).slice(0, 8000));
    } else if (!failedEmails.length || !runOpts.manual) {
      propsOut.deleteProperty(failedKey);
    }
    if (runOpts.manual) {
      digestRecordResult_(propsOut, cadence,
        (sent && !failures.length ? 'ok ' : (sent ? 'WARN ' : 'FAILED-ALL ')) + window.toIso
        + ': manual re-send to ' + attempted + ' recipient(s), sent ' + sent
        + (failures.length ? ' (' + failures.length + ' failure(s) -- see admin email; run the re-send again once fixed)' : '')
        + ' at ' + new Date());
    } else if (attempted === 0) {
      // P6 (the O-9 rule, ported from QueueReportEmail): a run that attempted
      // NOBODY -- zero matching active rows, or every row failed the O-3
      // dept validation -- is not a send and must not claim the window.
      // Nobody received anything, so clearing the marker cannot duplicate;
      // it means a subscriber added after the morning trigger (or a fixed
      // O-3 row) still gets this window on a manual re-run or a later
      // trigger inside it -- for weekly/monthly the alternative was losing
      // the whole week/month. The old code claimed the window and recorded
      // "ok … sent 0 of 0", an all-green no-op even when EVERY row failed.
      propsOut.deleteProperty(markerKey);
      digestRecordResult_(propsOut, cadence,
        (failures.length
          ? 'FAILED-ALL-VALIDATION ' + window.toIso + ': 0 attempted, ' + failures.length
            + ' row(s) failed dept validation (see admin email) -- run marker cleared; '
          // ENG-6 (broad-scan 2026-10-12): IDLE, not NO-SUBSCRIBERS. A cadence
          // nobody subscribes to (often weekly or monthly) is a normal state,
          // and the old bad-prefix outcome kept its Health row amber forever.
          // The queue report keeps NO-SUBSCRIBERS (O-9): there an armed
          // trigger with no recipient IS the mistake.
          : 'IDLE ' + window.toIso + ': no active ' + cadence
            + ' subscriber rows matched -- nothing to send, run marker NOT claimed; ')
        + 'run ' + digestResendFnName_(cadence) + '() from the editor (or wait for the next trigger '
        + 'inside the same window) once rows exist. At ' + new Date());
    } else if (sent === 0) {
      propsOut.deleteProperty(markerKey);
      digestRecordResult_(propsOut, cadence,
        'FAILED-ALL ' + window.toIso + ': 0 of ' + attempted + ' digests sent -- run marker '
        + 'cleared, so ' + digestResendFnName_(cadence) + '() from the editor (or the next '
        + 'trigger inside the same window) will send it. At ' + new Date());
    } else {
      // RUN-5: a run sent from the fallback list is not a plain ok -- WARN is a
      // needs-attention prefix (HEALTH_BAD_PREFIXES_).
      digestRecordResult_(propsOut, cadence,
        (cfgFellBack ? 'WARN ' : 'ok ') + window.toIso + ': sent ' + sent + ' of ' + attempted
        + (cfgFellBack ? ' -- the subscriber list came from the Digest Config SHEET because Neon (CONFIG_SOURCE=neon) '
            + 'was unreachable; it may be out of date, so check who was mailed' : '')
        + (failures.length ? ' (' + failures.length + ' failure(s) -- see admin email; '
            + digestResendFnName_(cadence) + '() re-sends to them only)' : '')
        + (runOpts.staleLatest !== undefined
            ? ' -- sent at the ' + DIGEST_DAILY_CUTOFF_HOUR + ':00 cutoff WITHOUT ' + window.toIso
              + ' data (DQE through ' + (runOpts.staleLatest || '(none)') + '); tiles carry the note'
            : '')
        + ' at ' + new Date());
    }
  } catch (propErr) { Logger.log('digest last-result record failed: %s', propErr); }
  // A swallowed per-subscriber failure was previously only in the log, so a
  // chronically failing recipient (bad address, per-recipient quota) stayed
  // invisible. Surface a single best-effort summary to admins; the run still
  // succeeds for the recipients that did go out.
  if (failures.length) {
    try { notifyDigestRecipientFailures_(cadence, failures); }
    catch (notifyErr) { Logger.log('notifyDigestRecipientFailures_ failed: %s', notifyErr); }
  }
  return { outcome: 'sent', attempted: attempted, sent: sent, failures: failures, window: window };
}

/**
 * Best-effort admin notification listing the recipients whose digest send
 * threw during a cadence run (see sendDigestsForCadence_). Separate from
 * notifyDigestFailure_, which fires when the whole run aborts (cfg read /
 * window compute). Never throws.
 */
function notifyDigestRecipientFailures_(cadence, failures) {
  const to = getAdminEmails_().join(',');
  if (!to) return;
  const lines = failures.map(function (f) {
    return '- ' + f.email + ' (' + (f.dept || '?') + '): ' + f.error;
  }).join('\n');
  sendAppEmail_({
    to:      to,
    subject: '[Dashboard] ' + cadence + ' digest: ' + failures.length
             + ' recipient' + (failures.length === 1 ? '' : 's') + ' failed to send',
    notice: {
      tone: 'warn', kicker: 'Admin notice · Manager digests',
      title: failures.length + ' ' + cadence + ' digest send' + (failures.length === 1 ? '' : 's') + ' failed',
      subtitle: 'The other recipients were delivered; the run completed',
      tiles: [{ label: 'Cadence', value: cadence }, { label: 'Failed', value: String(failures.length), tone: 'warn' },
              { label: 'Others', value: 'delivered', tone: 'good' }],
      list: { title: 'Failed recipients', items: failures.map(function (f) {
        return '<strong>' + appEsc_(f.email) + '</strong> (' + appEsc_(f.dept || '?') + '): ' + appEsc_(f.error);
      }) },
      stepsTitle: 'What to do',
      steps: [{ head: 'Fix the address.', body: 'Digest Config (Alerts modal): a typo or a departed mailbox is the usual cause; per-recipient quota is the other.' },
              { head: 'Verify with a preview.', body: 'Send yourself a preview for that department, then leave it to the next scheduled run.' }],
      ctaUrl: appDashUrl_('#/admin/alerts'), ctaLabel: 'Open Digest Config',
      footerHtml: 'Sent once per cadence run that had a failed recipient. INV-45 has the run semantics.',
    },
    body:    'These ' + cadence + ' digest sends failed (other recipients were '
             + 'unaffected, and the run otherwise completed):\n\n' + lines
             + '\n\nTime: ' + new Date(),
  });
}

/**
 * Computes dept totals for [fromIso, toIso] using the same summary
 * shape getDepartmentSummary returns. Direct private-helper call so the
 * trigger path does not depend on the public function's auth gate at all
 * (O-3: a time trigger DOES run as its installing owner -- CacheWarm calls
 * the gated public functions from a trigger by design, and F-27 measured
 * warm runs attributed to the installing admin -- but a private core is
 * still the cleaner shape for an engine).
 */
function computeDigestStats_(dept, fromIso, toIso) {
  const summary = computeSummary_(dept, fromIso, toIso, 'roster');
  return {
    rows:   (summary.rows || []).length,
    totals: summary.totals || {},
    meta:   summary.meta   || {},
  };
}

/**
 * Week-over-week "driver" narrative for the digest (#11). Reuses the
 * Overview's tested INV-48 logic (computeWowDelta_ + computeWowDriver_)
 * by building the `stats` shape those expect -- dept-level
 * `trendByDate` ({rung, answered, missed}) + per-agent `agentTrendByDate`
 * ({answered, missed}) -- over the 14-day window ending on `anchorIso`
 * (the digest window's end). computeWowDelta_ then carves the 7-day
 * current vs prior-7 windows internally and attaches `.driver` when
 * |deltaPct| >= WOW_DRIVER_THRESHOLD.
 *
 * Roster-scoped (rosterSet gate) so floaters (INV-53) and queue
 * sentinels (INV-23) never skew the dept's attribution -- matching
 * computeDigestStats_'s 'roster' scope. Best-effort: any failure (or
 * a quiet/low-activity dept) returns null and the digest renders
 * without the narrative.
 *
 * Returns the computeWowDelta_ shape: { curPct, prevPct, deltaPct,
 * driver? } or null.
 */
function computeDigestWowDriver_(dept, anchorIso) {
  try {
    const roster = getRosterForDepartment_(dept);
    const rosterSet = {};
    for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;

    // 14-day window ending on the anchor (7 current + 7 prior), the
    // same span computeWowDelta_ walks back from its anchor date.
    const anchorObj = parseIsoNoon_(anchorIso);
    const windowStartIso = Utilities.formatDate(
      new Date(anchorObj.getTime() - 13 * 86400000), TZ, 'yyyy-MM-dd');

    // Roster rows in the window, from either source, in the DAL row shape.
    const rosterRows = [];
    const keep = function (row) {
      if (!row || !row.dateIso || row.dateIso < windowStartIso || row.dateIso > anchorIso) return;
      const agent = String(row.agent || '').trim();
      if (!agent) return;
      if (/^A_Q_/.test(agent) || agent === 'Backup CSR') return;   // INV-23 sentinels
      if (!rosterSet[agent]) return;                                // roster-only (INV-53)
      rosterRows.push(row);
    };

    // B-2 DAL cutover (see alertRowsForDate_). Lower stakes than the alert
    // engine -- this helper is best-effort and a null just drops the digest's
    // WoW narrative -- but it read the sheet unconditionally, so on the neon
    // path with an aged sheet the narrative would quietly vanish from every
    // digest with nothing saying why.
    const dqeSource = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
    const neonCapable = (dqeSource === 'neon' && typeof neonFetchDqeRows_ === 'function');
    let usedNeon = false;
    if (neonCapable) {
      try {
        const dalRows = neonFetchDqeRows_(windowStartIso, anchorIso);
        if (neonDqeRowsUsable_(dalRows)) {
          for (let i = 0; i < dalRows.length; i++) keep(dalRows[i]);
          usedNeon = true;
        }
      } catch (e) {
        Logger.log('computeDigestWowDriver_: neon read failed, falling back to sheet: '
          + (e && e.message ? e.message : e));
        usedNeon = false;
      }
    }

    if (!usedNeon) {
      // S2A-1 queue-split half (broad-scan 2026-09-23, Batch 11): the DAL's
      // sheet primitive, not a private A..H read -- it carries col AI (the
      // per-queue split) that the narrowing below needs, and it is span-bounded
      // and memoized per execution (R40/R41) where the old read was whole-sheet.
      const sheetRows = sheetFetchDqeRows_(windowStartIso, anchorIso);
      for (let i = 0; i < sheetRows.length; i++) keep(sheetRows[i]);
    }

    // S2A-1 queue-split half: narrow like every other DQE reader ("every DQE
    // reader narrows through this ONE helper"), so under QUEUE_SPLIT_SCOPE=dept
    // the digest's week-over-week callout rates the SAME per-dept figures the
    // Overview tile and the My Department table show. Roster rows only, which is
    // queueSplitNarrowedCopy_'s contract; off = the same rows, untouched.
    const narrowed = queueSplitNarrowedCopy_(rosterRows, dept).rows;

    const trendByDate = {};        // iso -> { rung, answered, missed }
    const agentTrendByDate = {};   // agent -> iso -> { answered, missed }
    for (let i = 0; i < narrowed.length; i++) {
      const row = narrowed[i];
      const dateIso  = row.dateIso;
      const agent    = String(row.agent || '').trim();
      const rung     = Number(row.totalRung)     || 0;
      const missed   = Number(row.totalMissed)   || 0;
      const answered = Number(row.totalAnswered) || 0;

      // S2A-1 (broad-scan 2026-09-23): carry `missed` -- computeWowDelta_
      // rates through answerRatePct_ (DD-2), and under
      // ANSWER_RATE_FORMULA=answerable a missing `missed` made both weeks
      // answered/answered = 100%, so every digest said "no notable shift".
      // CompanyOverview's own trendByDate got this field in DD-2; this copy
      // did not.
      let t = trendByDate[dateIso];
      if (!t) t = trendByDate[dateIso] = { rung: 0, answered: 0, missed: 0 };
      t.rung += rung; t.answered += answered; t.missed += missed;

      let a = agentTrendByDate[agent];
      if (!a) a = agentTrendByDate[agent] = {};
      let b = a[dateIso];
      if (!b) b = a[dateIso] = { answered: 0, missed: 0 };
      b.answered += answered; b.missed += missed;
    }

    return computeWowDelta_(
      { trendByDate: trendByDate, agentTrendByDate: agentTrendByDate }, anchorIso);
  } catch (e) {
    Logger.log('computeDigestWowDriver_ failed: %s', e);
    return null;
  }
}

function sendDigestEmail_(opts) {
  const dept    = opts.dept;
  const to      = String(opts.to || '').trim();
  if (!to) throw new Error('Digest recipient is empty.');
  const format  = normalizeFormat_(opts.format);
  const rangeLabel = opts.fromIso === opts.toIso
    ? opts.fromIso
    : (opts.fromIso + ' – ' + opts.toIso);

  // Core content per Format: 'summary' = KPI tiles + the WoW driver
  // callout (the original digest); 'insights' = the Insights-report
  // rollup + per-agent delta table.
  let coreHtml;
  if (format === 'insights') {
    coreHtml = digestInsightsHtml_(dept, opts.fromIso, opts.toIso, opts.cadence);
  } else {
    coreHtml = digestSummaryHtml_(dept, opts.fromIso, opts.toIso,
      { stale: opts.staleLatest !== undefined });
  }

  // Deep link into the dashboard pre-primed to this digest's department and
  // window (the state-in-URL share format). The page compares against its
  // own preceding period (CA-2), so the link carries no comparison (MFC-6).
  // The intimidation hurdle is
  // highest at an empty report form; this link skips it entirely. Falls
  // back to the bare dashboard URL ('' when DASHBOARD_URL is unset, in
  // which case no button renders -- same degradation as before).
  const deepLink = digestDeepLink_(dept, opts.fromIso, opts.toIso, opts.cadence);
  const dashboardUrl = deepLink
    || PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '';
  const linkLabel = deepLink ? 'See the full breakdown in the dashboard' : 'Open Dashboard';

  // Round-16 (owner): the digest renders in the EmailKit house style (the
  // Daily Call Queue Report's design language), like every other report
  // email. The preview banner becomes a warn-toned callout row inside the
  // card; the CTA is the shell's bulletproof button.
  const previewRow = opts.isPreview
    ? ekRow_(ekCalloutHtml_('Preview only',
        'This is what ' + ekEsc_(opts.previewFor || '(the subscriber)')
        + ' would receive for the ' + ekEsc_(opts.cadence) + ' ' + ekEsc_(format)
        + ' digest on ' + ekEsc_(rangeLabel) + '.', 'warn'), '16px 26px 0')
    : '';

  // R31: the cutoff send names the gap instead of showing blank tiles.
  // S2A-5 (broad-scan 2026-09-23, Batch 8): only a ONE-day window is empty
  // for want of its day. A weekly / monthly window is missing its LAST day
  // (the gate checks the last business day), so its tiles already carry the
  // earlier days -- "the tiles below are empty" was false there.
  const multiDay = opts.fromIso !== opts.toIso;
  // EGC-3: later days are in, this one is not -- "has not landed yet" would
  // send the reader waiting for an import that already ran.
  const holeDay = (opts.staleLatest !== undefined && opts.staleLatest)
    ? lastBusinessDayOnOrBeforeIso_(opts.toIso) : '';
  const staleRow = (holeDay && opts.staleLatest > holeDay)
    ? ekRow_(ekCalloutHtml_('No data on file for ' + holeDay,
        'There is no call data for ' + ekEsc_(holeDay) + ', although later days have been imported (data is through '
        + ekEsc_(opts.staleLatest) + '). That day\u2019s import failed or was skipped, and an admin needs to run it again. '
        + (multiDay ? 'The figures below leave that day out.'
          : 'The tiles below are empty for that reason, not because the team took no calls.'),
        'warn'), '16px 26px 0')
    : (opts.staleLatest !== undefined)
    ? ekRow_(ekCalloutHtml_(multiDay ? ('Latest day not yet available for ' + rangeLabel)
                                     : ('Data not yet available for ' + rangeLabel),
        'The morning import had not landed for ' + ekEsc_(multiDay ? ('the end of ' + rangeLabel) : rangeLabel)
        + ' when this digest was ' + (opts.isPreview ? 'previewed' : 'sent')
        + ' (data is through ' + ekEsc_(opts.staleLatest || 'an earlier date') + '). '
        + (multiDay
          ? 'The figures below cover only the days that had landed; the rest will show in the dashboard once the import completes.'
          : 'The tiles below are empty for that reason, not because the team took no calls; the dashboard will show the day once the import completes.'),
        'warn'), '16px 26px 0')
    : '';

  const subject = (opts.isPreview ? '[Preview] ' : '')
    + 'Dashboard digest — ' + dept + ' — ' + rangeLabel;

  const htmlBody = ekShellHtml_({
    band: { tone: 'neutral', glyph: '&#9776;' },   // R30: uniform banded header
    kicker: 'Call Data · ' + (opts.cadence || 'scheduled') + ' digest',
    title: dept,
    subtitle: rangeLabel,
    preheader: dept + ' ' + (opts.cadence || '') + ' digest · ' + rangeLabel,
    // SF-2 (broad-scan 2026-11-24, scan F33): EmailKit's contract -- a report
    // email whose figures leave days out names them (ekExceptionNoteRow_). Both
    // formats read the window through the exception-aware readers, but the
    // summary said so only when the tiles came out zero.
    rowsHtml: previewRow + staleRow
      + ekExceptionNoteRow_((typeof exceptionDaysNoteFor_ === 'function') ? exceptionDaysNoteFor_(opts.fromIso, opts.toIso, dept) : undefined)
      + coreHtml,
    ctaUrl: dashboardUrl,
    ctaLabel: linkLabel,
    footerHtml: 'Sent by the Department Dashboard digest engine. To stop receiving these, '
      + 'ask an admin to remove your row from the &ldquo;Digest Config&rdquo; sheet (or set Active=FALSE).',
  });

  sendAppEmail_({
    to:       to,
    subject:  subject,
    htmlBody: htmlBody,
  });
}

/**
 * The 'summary' digest body, in the EmailKit house style (Round-16): the
 * answer-rate KPI tinted against the admin-tunable goal + Rung/Answered/
 * Missed tiles, the ATT caption, and the WoW driver callout (#11) with an
 * answer-first quiet-week fallback. Returns shell ROWS for ekShellHtml_.
 */
function digestSummaryHtml_(dept, fromIso, toIso, opts) {
  opts = opts || {};
  const stats   = computeDigestStats_(dept, fromIso, toIso);
  const totals  = stats.totals || {};
  const rung = Number(totals.totalRung) || 0;
  // DD-2: one formula (ANSWER_RATE_FORMULA); the tile shows '—' when the
  // active denominator is empty.
  const rateDenom = answerRateDenom_(totals.totalAnswered, totals.totalMissed, rung);
  const pct = answerRatePct_(totals.totalAnswered, totals.totalMissed, rung);
  const pctStr     = pct.toFixed(1) + '%';
  const rungStr    = ekFmtInt_(Number(totals.totalRung)     || 0);
  const ansStr     = ekFmtInt_(Number(totals.totalAnswered) || 0);
  const missedStr  = ekFmtInt_(Number(totals.totalMissed)   || 0);
  const attStr     = digestFormatHms_(Number(totals.attSeconds) || 0);
  const target     = digestAnswerTarget_(dept);

  const kpis = '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>'
    + ekKpiTd_('% answered', rateDenom > 0 ? pctStr : '—', {
        tone: rateDenom > 0 ? (pct >= target ? 'good' : 'bad') : 'neutral',
        subHtml: ekKpiSub_(ekEsc_(target + '% goal')),
        pad: 'padding-right:6px;' })
    + ekKpiTd_('Rung', rungStr, { pad: 'padding:0 3px;' })
    + ekKpiTd_('Answered', ansStr, { pad: 'padding:0 3px;' })
    + ekKpiTd_('Missed', missedStr, { pad: 'padding-left:6px;' })
    + '</tr></table>'
    + '<div style="font:11px ' + EK_SANS_ + ';color:' + EK_C_.mut + ';padding-top:8px;">'
    +   'Avg talk time: <strong>' + ekEsc_(attStr) + '</strong>'
    +   ' · ' + stats.rows + ' agent' + (stats.rows === 1 ? '' : 's') + ' with activity'
    + '</div>';

  // WoW "driver" narrative (#11): which agent's net answered/missed
  // change most explains the dept's week-over-week answer-rate shift.
  // Anchored on the digest window's end date; best-effort (null on a
  // quiet dept or any error -> no callout rendered).
  const wow = computeDigestWowDriver_(dept, toIso);
  let wowNarrative = digestWowNarrative_(wow);
  // Answer-first fallback: on a quiet week (no notable WoW driver) the
  // digest still ends with one plain-language takeaway, never bare tiles.
  if (!wowNarrative && rung > 0) {
    wowNarrative = ekCalloutHtml_('At a glance',
      'The team answered ' + ekEsc_(ansStr) + ' of ' + ekEsc_(rungStr)
      + ' rung calls (' + ekEsc_(pctStr) + ') across ' + stats.rows + ' agent'
      + (stats.rows === 1 ? '' : 's') + ' — no notable week-over-week shift.',
      'neutral');
  }

  // R32: a quiet window with FRESH data still explains its zero tiles. (A
  // stale send already carries the data-not-available callout above the
  // tiles -- sendDigestEmail_ -- so this one is skipped then.)
  // EXD-3 (#81): when the window's days were left out as exception days, the
  // zero tiles are the rule working, not a roster or mapping fault -- say so.
  let excDays = [];
  try {
    excDays = (typeof exceptionDaysInRange_ === 'function') ? (exceptionDaysInRange_(fromIso, toIso, dept) || []) : [];
  } catch (eX) { excDays = []; }
  const quietNote = (rung === 0 && !opts.stale && excDays.length)
    ? ekCalloutHtml_('Exception day' + (excDays.length === 1 ? '' : 's') + ' left out',
        excDays.map(function (d) { return ekEsc_(d.date) + (d.reason ? ' (' + ekEsc_(d.reason) + ')' : ''); }).join('; ')
        + (excDays.length === 1 ? ' is an exception day' : ' are exception days') + ' for ' + ekEsc_(dept)
        + ': the calls are left out of every report figure, so there is nothing to show for this period.', 'neutral')
    : (rung === 0 && !opts.stale)
    ? ekCalloutHtml_('No calls recorded',
        'No answered or missed calls were recorded for ' + ekEsc_(dept) + '\'s roster on '
        + ekEsc_(fromIso === toIso ? fromIso : (fromIso + ' – ' + toIso)) + '. If the team was '
        + 'working, the roster or the queue mapping may need a look (Operator State #44).', 'neutral')
    : '';
  return ekRow_(kpis)
    + (quietNote ? ekRow_(quietNote, '12px 26px 4px') : '')
    + (wowNarrative ? ekRow_(wowNarrative, '12px 26px 4px') : '');
}

/**
 * Cadence-appropriate prior window for the 'insights' digest format.
 * Daily -> null (computeInsights_'s INV-28 auto-adjacent default is
 * exactly "the previous day"). Weekly -> the window shifted back 7
 * days (previous Mon-Fri; the raw INV-28 window for a Mon-Fri range
 * would be the preceding Wed-Sun, comparing a workweek against mostly
 * weekend). Monthly -> the previous calendar month (lengths may
 * differ by up to 3 days -- below the INV-35 1.2x mismatch bar).
 */
function digestInsightsPrior_(cadence, fromIso, toIso) {
  if (cadence === 'weekly') {
    const shift = function (iso) {
      const p = iso.split('-');
      const d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]) - 7, 12);
      return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
    };
    return { from: shift(fromIso), to: shift(toIso) };
  }
  if (cadence === 'monthly') {
    const p = fromIso.split('-');
    const first = new Date(Number(p[0]), Number(p[1]) - 2, 1, 12);
    const last  = new Date(Number(p[0]), Number(p[1]) - 1, 0, 12);
    return {
      from: Utilities.formatDate(first, TZ, 'yyyy-MM-dd'),
      to:   Utilities.formatDate(last,  TZ, 'yyyy-MM-dd'),
    };
  }
  return null;   // daily: INV-28 auto-adjacent = the previous day
}

/**
 * Builds the state-in-URL deep link this digest's button targets: the
 * Insights report primed with the digest's department and window -- the
 * `#/route?dept=...&from=...&to=...` format the dashboard's SHARE_STATE_
 * registry reads. Returns '' when DASHBOARD_URL is unset (caller falls back
 * to the old generic link).
 *
 * MFC-6 (cycle 262, scan F46): the link used to add `mode=custom&pfrom&pto`
 * for the weekly / monthly cadence. Since CA-2 the page ignores a link's
 * comparison and always compares against the preceding period (INV-28), so
 * those parameters promised a comparison the page never showed. The email's
 * own deltas still use digestInsightsPrior_ (the previous calendar month for
 * the monthly digest), which can differ from the page's by a few days.
 */
function digestDeepLink_(dept, fromIso, toIso, cadence) {
  const base = String(PropertiesService.getScriptProperties()
    .getProperty('DASHBOARD_URL') || '').trim();
  if (!base) return '';
  const roster = getRosterForDepartment_(dept);
  // F16 (broad-scan 2026-10-14): the link names its dept. Without it a
  // multi-dept (or ALL) recipient landed on Insights for whatever dept the
  // page defaulted to, with THIS dept's roster as the agent pick. The client
  // honours it only for a dept the viewer may see (SHARE_STATE_ '/report/insights').
  const parts = ['dept=' + encodeURIComponent(dept), 'from=' + fromIso, 'to=' + toIso];
  if (roster.names.length) {
    parts.push('agents=' + encodeURIComponent(roster.names.join('|')));
  }
  return base.split('#')[0] + '#/report/insights?' + parts.join('&');
}

/**
 * One narrated takeaway sentence from an Insights teamStats block --
 * the digest's answer-first line. Empty string on a no-activity window.
 */
function digestTakeaway_(teamStats) {
  const t = teamStats || {};
  const rung = (t.rung && t.rung.val) || 0;
  const prevRung = (t.rung && t.rung.prev) || 0;
  if (!rung && !prevRung) return '';
  const pct = t.pct || {};
  const dp = Number(pct.deltaPct || 0);
  let phrase = '';
  if (prevRung > 0) {
    phrase = Math.abs(dp) < 0.05
      ? ', about the same as the prior period'
      : ', ' + (dp > 0 ? 'up ' : 'down ') + Math.abs(dp).toFixed(1) + ' points vs the prior period';
  }
  return 'The team answered ' + ((t.answered && t.answered.formatted) || 0)
       + ' of ' + ((t.rung && t.rung.formatted) || 0) + ' rung calls ('
       + ((pct.formatted) || '0%') + phrase + ').';
}

// (digestDeltaHtml_ RETIRED, Round-16 -- insEkDelta_ in InsightsReport.gs is
// the kit-styled delta span every email renders through now.)

/**
 * The 'insights' digest body: the dept's full-roster Insights run
 * (team rollup deltas + a per-agent delta table) vs the
 * cadence-appropriate prior window. Reuses computeInsights_ verbatim
 * -- the SAME aggregation the Insights modal serves -- with the full
 * roster as the selection, so floaters are naturally excluded
 * (roster-only, matching computeDigestStats_'s 'roster' scope).
 * Returns an HTML fragment (no MailApp), so it's unit-testable.
 */
function digestInsightsHtml_(dept, fromIso, toIso, cadence) {
  const roster = getRosterForDepartment_(dept);
  if (!roster.names.length) {
    return ekRow_(ekCalloutHtml_('', 'No roster found for ' + ekEsc_(dept)
      + ' — nothing to report.', 'neutral'), '16px 26px 4px');
  }
  const prior = digestInsightsPrior_(cadence, fromIso, toIso);
  const data = computeInsights_(dept, fromIso, toIso, roster.names.slice(), roster,
                                prior ? prior.from : '', prior ? prior.to : '');
  // Round-16: the digest's insights format renders through the SAME EmailKit
  // rows as the Insights page's "Email report" (insEmailReportRows_,
  // InsightsReport.gs) -- one renderer, two senders, identical output. The
  // old renderInsightsEmailBody_/Summary renderers are retired with it.
  return insEmailReportRows_(data);
}

// (renderInsightsEmailBody_ RETIRED, Round-16 -- the digest's insights
// format and the Insights page email both render insEmailReportRows_,
// InsightsReport.gs.)

/**
 * Density Phase 2 (#9): the SUMMARY variant of the Insights email --
 * takeaway line + the rollup tiles + ONLY the agents currently behind the
 * team's answer rate (with a minimum-volume gate so a two-call agent isn't
 * flagged). Deliberately a PLAIN DEFINITION ("answer rate below the team
 * average this window, min N answerable calls") rather than a replica of
 * the page's client-side tier classifier -- close enough to agree in
 * practice, honest when it doesn't. Full detail stays one click away via
 * the dashboard button the caller appends.
 */
var INSIGHTS_EMAIL_MIN_CALLS_ = 10;   // answerable calls (answered+missed) gate

// (renderInsightsEmailSummary_ RETIRED, Round-16 -- insEmailSummaryRows_
// in InsightsReport.gs is the kit-styled summary body now; the min-calls
// gate above still feeds it.)

/**
 * Renders the WoW "driver" callout (#11) from a computeDigestWowDriver_
 * result. Empty string when there's no notable shift / no attributable
 * agent (wow null or wow.driver absent) -- the digest then shows just
 * the KPI tiles, as before. Sage callout for an answer-rate gain,
 * amber for a drop, mirroring the dashboard's good/warn valence.
 */
function digestWowNarrative_(wow) {
  if (!wow || !wow.driver) return '';
  const d = wow.driver;
  const up = (Number(wow.deltaPct) || 0) > 0;
  const arrow = up ? '▲' : '▼';                 // ▲ / ▼
  const deltaTxt = (wow.deltaPct > 0 ? '+' : '') + Number(wow.deltaPct).toFixed(1) + ' pts';
  const metricWord = d.metric === 'missed' ? 'missed' : 'answered';
  const absDelta = Math.abs(Number(d.delta) || 0);
  const moreFewer = (Number(d.delta) || 0) >= 0 ? 'more' : 'fewer';
  const sentence =
      escapeHtmlServer_(d.agent) + ' ' + metricWord + ' ' + absDelta + ' ' + moreFewer
    + ' call' + (absDelta === 1 ? '' : 's')
    + ' over the last 7 days (' + d.cur + ' vs ' + d.prev + ' the 7 days before)'
    + ' — the biggest driver of the department’s '
    + (up ? 'answer-rate gain' : 'answer-rate drop') + '.';

  // Round-16: EmailKit callout (sage gain / warm drop), rendered inside the
  // digest's shell row rather than carrying its own outer margins.
  return ekCalloutHtml_(
    'What changed · answer rate ' + arrow + ' ' + deltaTxt + ' week-over-week',
    sentence, up ? 'good' : 'warn');
}

// (digestStatTile_ + digestHeroHtml_ RETIRED, Round-16 -- the summary
// digest renders EmailKit KPI tiles; the answer-rate hero folded into the
// tinted %-answered tile with its goal sub-line.)

// F (digest redesign): the answer-first hero -- a big answer-rate %, a
// status verdict pill (the SAME 92% company standard the dashboard tints
// on), and an email-safe target bar (filled <td> cells, no CSS bars). Leads
// the summary email so a manager reads "where do we stand" before the tiles.
// `pctNum` is the numeric answer rate (0-100); `rung` gates the no-data case.
// Company answer-rate standard (matches benchValueCls_): the admin-tunable
// global target (ANSWER_TARGETS Script Property, Config.gs registry) with
// the seed default as fallback -- read at send time, so a change applies to
// the next digest without a redeploy.
function digestAnswerTarget_(dept) {
  // R23: dept-aware -- CSR keeps its 92 override while the global seed is 80.
  try { return getAnswerStandardFor_(dept || null).target; } catch (e) { return ANSWER_TARGET_DEFAULT; }
}
function digestFormatHms_(totalSeconds) {
  totalSeconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = function (n) { return n < 10 ? '0' + n : String(n); };
  return h + ':' + pad(m) + ':' + pad(s);
}

// -- Config / triggers --------------------------------------------

/**
 * Raw Digest Config rows as a 2D array in column order
 * [Email, Department, Cadence, Active, Notes, Format], from the ACTIVE source
 * (C3: Neon `digest_config` when CONFIG_SOURCE=neon, else the sheet; Neon
 * falls back to the sheet on error). readDigestConfig_ applies the SAME
 * parse to either, so parity is exact. Returns [] (never throws).
 */
// RUN-5: set when CONFIG_SOURCE=neon and the subscriber list had to come from
// the SHEET instead (Neon unreachable). Under that setting the sheet is no
// longer written, so its list can be out of date -- the cadence run says so.
var DIGEST_CONFIG_FELL_BACK_ = false;
function digestConfigRawValues_() {
  if (typeof getConfigSource_ === 'function' && getConfigSource_() === 'neon') {
    const neon = neonDigestConfigRawValues_();
    if (neon !== null) return neon;
    DIGEST_CONFIG_FELL_BACK_ = true;
    Logger.log('digestConfigRawValues_: CONFIG_SOURCE=neon but the Neon read failed -- using the Digest Config SHEET, '
      + 'which may be out of date (a subscriber removed since the flip is still on it).');
  }
  return sheetDigestConfigRawValues_();
}

/** SHEET-only raw read (no CONFIG_SOURCE dispatch) -- used by the flag-aware
 * reader above and read DIRECTLY by compareDigestConfigSources (F-5). */
function sheetDigestConfigRawValues_() {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.DIGEST_CONFIG);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  // Width covers the Format column (col F, appended at the end of the
  // row -- the Alert Config Skip Dates precedent). Pre-existing sheets
  // keep their 5-col header; col F reads back as '' and normalizes to
  // 'summary', so behavior is unchanged until an admin sets a value.
  return sheet.getRange(2, 1, lastRow - 1, DIGEST_CONFIG_HEADERS.length).getValues();
}

/** Lazily create digest_config (composite PK: one digest per email per dept). */
function ensureDigestConfigTable_(conn) {
  const ddl = conn.createStatement();
  ddl.execute('CREATE TABLE IF NOT EXISTS digest_config ('
    + 'email text, department text, cadence text, '
    + 'active boolean NOT NULL DEFAULT true, notes text, format text, '
    + 'PRIMARY KEY (email, department))');
  ddl.close();
}

/** Neon -> the same 6-col raw row order; null on unreachable/error. */
function neonDigestConfigRawValues_() {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    ensureDigestConfigTable_(conn);
    // EGC-7: the lower-case row first -- the one the editor writes -- so a
    // mixed-case twin left by an older backfill cannot be the row that counts.
    const sql = "SELECT COALESCE(json_agg(t ORDER BY lower(t.email), t.department, (t.email = lower(t.email)) DESC), '[]')::text AS j FROM ("
      + 'SELECT email, department, cadence, active, notes, format FROM digest_config) t';
    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'config');   // OD-3
    rs.close(); stmt.close();
    return JSON.parse(json || '[]').map(function (r) {
      return [r.email || '', r.department || '', r.cadence || '',
              (r.active === false ? 'FALSE' : 'TRUE'), r.notes || '', r.format || ''];
    });
  } catch (e) {
    return null;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

function readDigestConfig_() {
  return parseDigestConfigValues_(digestConfigRawValues_());
}

/** The shared raw-rows -> entries parse, applied identically to either
 * source (sheet or Neon) so parity is exact. */
function parseDigestConfigValues_(values) {
  if (!values || !values.length) return [];
  const out = [];
  const seenKey = {};   // O-4: OPS-9 first-row-wins on hand-edited duplicates
  for (let i = 0; i < values.length; i++) {
    const email   = String(values[i][0] || '').trim();
    const dept    = String(values[i][1] || '').trim();
    if (!email || !dept) continue;
    const cadenceRaw = String(values[i][2] || '').trim();
    const cadence = normalizeCadence_(cadenceRaw);
    // OPS-6 (the Alert Config F4 pattern): an unrecognized/blank cadence is
    // FLAGGED, not dropped -- a dropped row was invisible in the admin
    // modal too, so a typo'd hand-edit ("biweekly", "Daily!") silently
    // killed the subscription with no signal anywhere. cadence '' never
    // matches a trigger cadence, so flagged rows still never send; the
    // modal renders a "⚠ invalid" chip instead.
    const rawActive = values[i][3];
    const active = !(rawActive === false || rawActive === 'FALSE' || rawActive === 'false'
                  || rawActive === 0 || rawActive === 'no' || rawActive === 'No');
    const entry = {
      email:      email,
      department: dept,
      cadence:    cadence,
      cadenceRaw: cadenceRaw,
      invalidCadence: !cadence,
      active:     active,
      notes:      String(values[i][4] || '').trim(),
      format:     normalizeFormat_(String(values[i][5] || '')),
    };
    // O-4 (the OPS-9 pattern, previously Alert-Config-only): the sheet editor
    // upserts by (email, department) and the Neon table PKs on it, but a
    // hand-edited sheet can carry duplicate rows -- which double-sent the
    // digest on every run. First row wins; later copies are flagged (kept in
    // the list so the modal shows them) and the send loop skips them.
    const key = email.toLowerCase() + '\u0001' + dept;
    if (seenKey[key]) entry.duplicateRow = true;
    seenKey[key] = true;
    out.push(entry);
  }
  return out;
}

// -- C3 Digest Config -> Neon migration (editor-run; data layer only) -----
// Backfill + parity, mirroring the Alert Config / Dept Config cutover. The
// reader (digestConfigRawValues_) honors CONFIG_SOURCE with sheet fallback.
// Flipping to neon needs an admin edit UI (hand-edited today) -- remaining C3.

/** Upsert one digest_config row (email+department PK). Used by the backfill.
 *  Stores the RAW cadence/format text so the reader's normalize* runs the
 *  same on both sources. */
function neonUpsertDigestConfigRow_(rec) {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) throw new Error('Neon unreachable -- digest_config write skipped.');
  try {
    ensureDigestConfigTable_(conn);
    const sql = 'INSERT INTO digest_config (email, department, cadence, active, notes, format) '
      + 'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (email, department) DO UPDATE SET '
      + 'cadence=EXCLUDED.cadence, active=EXCLUDED.active, notes=EXCLUDED.notes, format=EXCLUDED.format';
    // EGC-7 (cycle 262, scan F61): the key is the lower-cased address (R8-B4),
    // whoever writes it. The backfill kept the sheet's case and ON CONFLICT is
    // exact, so the first edit of "Bob@x.com" made a second row and the old
    // one could stay the live one -- a deactivation that did not take.
    const email = String(rec.email || '').trim().toLowerCase();
    const st = conn.prepareStatement(sql);
    st.setString(1, email);
    st.setString(2, rec.department);
    st.setString(3, rec.cadence || '');
    st.setBoolean(4, !!rec.active);
    st.setString(5, rec.notes || '');
    st.setString(6, rec.format || '');
    st.executeUpdate();
    st.close();
    // AFTER the upsert, so a failure here leaves a spare row, never none.
    const old = conn.prepareStatement('DELETE FROM digest_config WHERE lower(email)=? AND department=? AND email<>?');
    old.setString(1, email);
    old.setString(2, rec.department);
    old.setString(3, email);
    old.executeUpdate();
    old.close();
  } finally {
    try { conn.close(); } catch (e) {}
  }
}

function backfillDigestConfigToNeon() {
  assertAdmin_();
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.DIGEST_CONFIG);
  let n = 0;
  if (sheet && sheet.getLastRow() >= 2) {
    const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, DIGEST_CONFIG_HEADERS.length).getValues();
    const seen = {};   // EGC-7: FIRST row wins on a duplicated key, as parseDigestConfigValues_ reads the sheet
    values.forEach(function (r) {
      const email = String(r[0] || '').trim(), dept = String(r[1] || '').trim();
      if (!email || !dept) return;
      const key = email.toLowerCase() + '\u0001' + dept;
      if (seen[key]) return;
      seen[key] = true;
      neonUpsertDigestConfigRow_({
        email: email, department: dept, cadence: String(r[2] || '').trim(),
        active: !(r[3] === false || r[3] === 'FALSE' || r[3] === 'false' || r[3] === 0 || r[3] === 'no' || r[3] === 'No'),
        notes: String(r[4] || '').trim(), format: String(r[5] || '').trim(),
      });
      n++;
    });
  }
  Logger.log('backfillDigestConfigToNeon: upserted %s row(s).', n);
  return { upserted: n };
}

function compareDigestConfigSources() {
  assertAdmin_();
  // F42: an ORDERED [key, fingerprint] list -- the old key->value map kept the
  // LAST row of a duplicated key while the live run loop honours the first.
  const norm = function (rows) {
    return rows.map(function (e) {
      return [e.email.toLowerCase() + '|' + e.department, JSON.stringify([e.cadence, e.active, e.notes, e.format])];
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
  const sheetRows = parseDigestConfigValues_(sheetDigestConfigRawValues_());
  const neonRaw = neonDigestConfigRawValues_();
  if (neonRaw === null) {
    Logger.log('compareDigestConfigSources: NEON UNREACHABLE -- no comparison performed. '
      + 'Do NOT flip CONFIG_SOURCE on this result.');
    return { clean: false, compared: 0, error: 'Neon unreachable -- no comparison performed.',
             missingInNeon: [], missingInSheet: [], mismatched: [], duplicates: [] };
  }
  const neonRows = parseDigestConfigValues_(neonRaw);
  return configSourceCompare_('compareDigestConfigSources', norm(sheetRows), norm(neonRows));
}

// -- C3 Digest Config WRITE path (admin editor RPCs) ----------------------
// Public, admin-gated CRUD so subscribers are managed from the Alerts modal
// instead of by hand. Writes the ACTIVE source (Neon when CONFIG_SOURCE=neon,
// else the sheet). INV-01 config-write mitigations: assertAdmin_ + validation
// + LockService (+ audit log). Keyed by (email, department).

function saveDigestConfigRow(req) {
  assertAdmin_();
  // R8-B4: normalize case at the editor. The sheet upsert matches the
  // existing row case-INsensitively, but Neon's ON CONFLICT (email,
  // department) PK is exact-case -- with CONFIG_SOURCE=neon, saving
  // "Bob@x.com" then "bob@x.com" created TWO rows where the sheet path
  // edited one (downstream was protected by the O-4 duplicateRow flag,
  // but the admin saw a permanent "duplicate" chip and a phantom parity
  // mismatch). Lowercasing here feeds BOTH stores the same key; the
  // sheet's case-insensitive match means an existing mixed-case row is
  // updated in place rather than duplicated.
  const email = String((req && req.email) || '').trim().toLowerCase();
  const department = String((req && req.department) || '').trim();
  if (!acIsValidEmail_(email)) throw new Error('Enter a valid email address.');
  if (!department) throw new Error('Department is required.');
  if (getAllDepartments_().indexOf(department) === -1) {
    throw new Error('"' + department + '" is not a department. It must match a DO NOT EDIT! column header exactly.');
  }
  const cadence = normalizeCadence_(String((req && req.cadence) || ''));
  if (!cadence) throw new Error('Cadence must be daily, weekly, or monthly.');
  const rec = {
    email: email, department: department, cadence: cadence,
    active: !(req && req.active === false), notes: String((req && req.notes) || '').trim().slice(0, 500),
    format: normalizeFormat_(String((req && req.format) || '')),
  };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  try {
    if (typeof getConfigSource_ === 'function' && getConfigSource_() === 'neon') neonUpsertDigestConfigRow_(rec);
    else sheetUpsertDigestConfigRow_(rec);
    Logger.log('saveDigestConfigRow: %s/%s by %s', email, department, Session.getActiveUser().getEmail());
  } finally { lock.releaseLock(); }
  return { saved: true };
}

function sheetUpsertDigestConfigRow_(rec) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.DIGEST_CONFIG);
  if (!sheet) throw new Error('Digest Config sheet missing -- run setup().');
  // A-4: email + notes are admin free text (the regex admits a formula-leading
  // address); dept / cadence / format are validated enums.
  const row = [sheetSafeCell_(rec.email), rec.department, rec.cadence, rec.active ? 'TRUE' : 'FALSE', sheetSafeCell_(rec.notes || ''), rec.format || ''];
  const lastRow = sheet.getLastRow();
  let found = -1;
  if (lastRow >= 2) {
    const vals = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
    for (let i = 0; i < vals.length; i++) {
      if (String(vals[i][0] || '').trim().toLowerCase() === rec.email.toLowerCase()
          && String(vals[i][1] || '').trim() === rec.department) { found = i + 2; break; }
    }
  }
  if (found > 0) sheet.getRange(found, 1, 1, 6).setValues([row]);
  else sheet.appendRow(row);
}

function removeDigestConfigRow(req) {
  assertAdmin_();
  const email = String((req && req.email) || '').trim();
  const department = String((req && req.department) || '').trim();
  if (!email || !department) throw new Error('Email and department are required.');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  let removed = 0;
  try {
    if (typeof getConfigSource_ === 'function' && getConfigSource_() === 'neon') removed = neonRemoveDigestConfigRow_(email, department);
    else removed = sheetRemoveDigestConfigRow_(email, department);
    Logger.log('removeDigestConfigRow: removed %s for %s/%s by %s', removed, email, department, Session.getActiveUser().getEmail());
  } finally { lock.releaseLock(); }
  return { removed: removed };
}

function sheetRemoveDigestConfigRow_(email, department) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.DIGEST_CONFIG);
  if (!sheet || sheet.getLastRow() < 2) return 0;
  const vals = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
  let removed = 0;
  for (let i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][0] || '').trim().toLowerCase() === email.toLowerCase()
        && String(vals[i][1] || '').trim() === department) { sheet.deleteRow(i + 2); removed++; }
  }
  return removed;
}

function neonRemoveDigestConfigRow_(email, department) {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) throw new Error('Neon unreachable -- digest_config delete skipped.');
  let n = 0;
  try {
    ensureDigestConfigTable_(conn);
    const st = conn.prepareStatement('DELETE FROM digest_config WHERE lower(email)=lower(?) AND department=?');
    st.setString(1, email);
    st.setString(2, department);
    n = st.executeUpdate() || 0;
    st.close();
  } finally { try { conn.close(); } catch (e) {} }
  return n;
}

function normalizeCadence_(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (s === 'daily' || s === 'd' || s === 'day') return 'daily';
  if (s === 'weekly' || s === 'w' || s === 'week') return 'weekly';
  if (s === 'monthly' || s === 'm' || s === 'month') return 'monthly';
  return '';
}

/**
 * Format column normalization: 'insights' (and the tolerated synonyms
 * 'detail' / 'agents') selects the Insights-report digest; anything
 * else -- including the empty col F on pre-Format sheets -- is the
 * original 'summary'.
 */
function normalizeFormat_(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (s === 'insights' || s === 'insight' || s === 'detail' || s === 'agents') return 'insights';
  return 'summary';
}

/**
 * Returns { fromIso, toIso } for the digest window given a cadence
 * and a reference "now" date.
 *   daily   -> previous calendar day (single-day range)
 *   weekly  -> previous Mon-Fri (5-day range)
 *   monthly -> previous calendar month (1st..last day)
 * Returns null on bad cadence.
 */
function digestWindowFor_(cadence, now) {
  const tz = TZ;
  const fmt = function (d) { return Utilities.formatDate(d, tz, 'yyyy-MM-dd'); };
  if (cadence === 'daily') {
    // Previous BUSINESS day (F-6), skipping weekends AND -- since S5 --
    // company holidays (the Tuesday after a Monday holiday covers Friday).
    // Shared walker (Util.gs::prevBusinessDayIso_) keeps this identical to
    // the alerts engine's assessed day. Sat/Sun/holiday "now" values only
    // reach here via manual runs / previews (the trigger entry skips those
    // runs) -- they resolve the same way, so a preview shows what the
    // subscriber actually receives.
    const iso = prevBusinessDayIso_(now);
    return { fromIso: iso, toIso: iso };
  }
  if (cadence === 'weekly') {
    // Find the most recent Monday before today, then go back 7 days
    // to get the prior week's Monday; Friday = Monday + 4.
    const dow = now.getDay();   // 0=Sun..6=Sat
    // Days since most recent Monday (treat Sun as 6 since last Mon).
    const daysSinceMon = (dow === 0) ? 6 : (dow - 1);
    const thisMon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysSinceMon, 12);
    const lastMon = new Date(thisMon.getFullYear(), thisMon.getMonth(), thisMon.getDate() - 7, 12);
    const lastFri = new Date(lastMon.getFullYear(), lastMon.getMonth(), lastMon.getDate() + 4, 12);
    return { fromIso: fmt(lastMon), toIso: fmt(lastFri) };
  }
  if (cadence === 'monthly') {
    // Previous calendar month, robust to being fired on any day of the
    // current month (the trigger targets the 1st, but a manual run /
    // preview can happen anytime).
    const first = new Date(now.getFullYear(), now.getMonth() - 1, 1, 12);
    const last  = new Date(now.getFullYear(), now.getMonth(), 0, 12);
    return { fromIso: fmt(first), toIso: fmt(last) };
  }
  return null;
}

function uninstallDigestTriggers_() {
  digestClearRetryTriggers_();   // R31: a pending one-shot retry goes with them
  digestDeleteCadenceTriggers_();
}

/** The three cadence triggers only (never a one-shot retry). */
function digestDeleteCadenceTriggers_() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    const fn = triggers[i].getHandlerFunction();
    if (fn === 'runDailyDigests_' || fn === 'runWeeklyDigests_' || fn === 'runMonthlyDigests_') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function getDigestTriggerStatus_() {
  let daily = false, weekly = false, monthly = false;
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    const fn = triggers[i].getHandlerFunction();
    if (fn === 'runDailyDigests_')   daily   = true;
    if (fn === 'runWeeklyDigests_')  weekly  = true;
    if (fn === 'runMonthlyDigests_') monthly = true;
  }
  return { daily: daily, weekly: weekly, monthly: monthly };
}

function notifyDigestFailure_(cadence, err) {
  try {
    const to = getAdminEmails_().join(',');
    if (!to) return;
    const fnName = cadence === 'daily'   ? 'runDailyDigests_'
                 : cadence === 'weekly'  ? 'runWeeklyDigests_'
                 : cadence === 'monthly' ? 'runMonthlyDigests_'
                 : '(' + cadence + ' digest run)';
    const resendFn = digestResendFnName_(cadence);   // SF-1: the one the editor can run
    sendAppEmail_({
      to:      to,
      subject: '[Dashboard] ' + cadence + ' digest run failed',
      notice: {
        tone: 'bad', kicker: 'Admin notice · Manager digests', title: cadence + ' digest run failed',
        subtitle: 'No digests went out for this run',
        tiles: [{ label: 'Cadence', value: cadence }, { label: 'Handler', value: fnName },
                { label: 'Digests sent', value: 'none', tone: 'bad' }],
        callout: { kicker: 'Error', html: appEsc_((err && err.message) ? err.message : String(err)), tone: 'warn' },
        stepsTitle: 'What to check',
        steps: [{ head: 'Digest Config rows.', body: 'A malformed row (unknown dept, bad cadence) fails the whole run before any send.' },
                { head: 'Execution log.', body: 'Apps Script → Executions → ' + appEsc_(fnName) + ' for the full trace.' },
                // EN-4: the old text promised "the next scheduled run retries" -- it does
                // not: that run computes the NEXT window, so this one's digests were lost.
                { head: 'Re-send.', body: 'The next scheduled run does NOT retry this window -- it assesses the next one. Run '
                  + appEsc_(resendFn) + '() from the editor (Run menu, no arguments) once the cause is fixed and before '
                  + 'the next scheduled run; a window already claimed goes only to the recipients that failed, so nothing is sent twice.' }],
        mono: { title: 'Stack', text: (err && err.stack) ? err.stack : '(no stack)' },
        ctaUrl: appDashUrl_('#/admin/alerts'), ctaLabel: 'Open Digest Config',
        footerHtml: 'Sent when a whole digest run aborts (cfg read / window compute). Operator State #12 has the checklist.',
      },
      body:    fnName
               + ' threw: ' + ((err && err.message) ? err.message : String(err))
               + '\n\nTime: ' + new Date()
               + '\n\nStack:\n' + ((err && err.stack) ? err.stack : '(no stack)'),
    });
  } catch (mailErr) {
    Logger.log('Also failed to email digest failure: %s', mailErr);
  }
}
