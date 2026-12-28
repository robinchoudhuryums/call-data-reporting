/**
 * DQE-silence watchdog (optional, admin-toggled): alerts when a department's
 * QUEUE keeps taking calls while its AGENT data has gone dark.
 *
 * Born from a real two-month blind spot (2026-06-17 → 2026-08-13): the phone
 * system dropped the `A_Q_FieldOps_Power` token from the caller-ID column the
 * DQE build keys queue recognition on, so every agent leg for that queue was
 * silently skipped -- no DQE rows, no orphans, nothing red anywhere -- while
 * QCD (built from a different source) kept reporting the queue answering
 * ~25 calls/day. Nothing cross-checks the two, so the only detector was a
 * human noticing an empty department page. This engine IS that cross-check:
 * "queue shows volume, dept shows zero agent rows" is exactly one predicate,
 * assessed daily.
 *
 * Detection contract (the pure core is dqeSilenceAssess_, unit-tested):
 *  - A dept is SILENT on a day when its mapped queues (getDeptQcdQueues_,
 *    Dept Config over the constant, INV-54) show QCD 'Total Calls' volume > 0
 *    while ZERO DQE rows exist for its roster names (exact match, INV-04 --
 *    the same predicate the My Department table lives by, so this fires
 *    exactly when that page goes blind).
 *  - Silent days grow a per-dept STREAK carrying accumulated QCD calls; a day
 *    with DQE rows ends the episode (entry deleted, alert re-arms); a day
 *    with neither QCD nor DQE volume is NO SIGNAL and leaves the streak
 *    untouched (a quiet queue proves nothing either way).
 *  - Alert once per episode, when BOTH thresholds pass: days >= MIN_DAYS
 *    (default 2 -- one day can be a legitimate all-hands-out day) AND
 *    accumulated calls >= MIN_CALLS (default 5 -- so a 1-call/day dept like
 *    Denials still alerts once enough calls have gone agent-invisible,
 *    instead of never crossing a per-day volume bar).
 *
 * Gating + safety (the IngestWatchdog discipline):
 *  - No-ops cheaply when DQE_SILENCE_WATCH_ENABLED != 'true'.
 *  - Runs weekday mornings; skips weekends + company holidays; always
 *    assesses the PREVIOUS BUSINESS DAY (prevBusinessDayIso_), so a Monday
 *    run judges Friday.
 *  - An unreadable QCD grid or DQE read is INCONCLUSIVE: state untouched,
 *    result property says so, never a false alarm. The day is kept in
 *    DQE_SILENCE_RECHECK and read again on the next run, BEFORE that run's own
 *    day, so days are always assessed in order (SIG-5).
 *  - Best-effort: the trigger entry point never throws.
 *
 * DQE read goes through the DAL (neonFetchDqeRows_/sheetFetchDqeRows_ per
 * getDqeReadSource_), NOT a private sheet scan -- so this reader is cut over
 * by construction (the B-2 rule) and judges the same source the dashboard
 * reads.
 *
 * Operator setup (editor-run, admin): installDqeSilenceWatchTrigger() /
 * uninstallDqeSilenceWatchTrigger() / getDqeSilenceWatchStatus(); manual
 * sweep via runDqeSilenceCheckNow(). Tunables (Script Properties):
 *   DQE_SILENCE_MIN_DAYS   (default 2)
 *   DQE_SILENCE_MIN_CALLS  (default 5)
 *   DQE_SILENCE_HOUR       (0-23, default 11 Central -- after ingest + DQE build)
 * Outcome state (written by the engine, read by the Health page):
 *   DQE_SILENCE_WATCH_LAST / DQE_SILENCE_WATCH_LAST_RESULT / DQE_SILENCE_STREAKS
 *   / DQE_SILENCE_RECHECK
 */

var DQE_SILENCE_DEFAULT_HOUR = 11;
var DQE_SILENCE_DEFAULT_MIN_DAYS = 2;
var DQE_SILENCE_DEFAULT_MIN_CALLS = 5;
var DQE_SILENCE_RECHECK_MAX_ = 5;          // waiting days read again per run (two reads each)
var DQE_SILENCE_RECHECK_MAX_AGE_DAYS_ = 14; // the Call_Legs window: older cannot be rebuilt anyway

// ── Public (admin-gated) API ──────────────────────────────────────────

function getDqeSilenceWatchStatus() {
  assertAdmin_();
  return logStatusReturn_(getDqeSilenceWatchStatus_());
}

function installDqeSilenceWatchTrigger() {
  assertAdmin_();
  PropertiesService.getScriptProperties().setProperty('DQE_SILENCE_WATCH_ENABLED', 'true');
  installDqeSilenceWatchTrigger_();
  recordTriggerInstaller_('runDqeSilenceWatch_', true);   // EN-1
  return logStatusReturn_(getDqeSilenceWatchStatus_());
}

function uninstallDqeSilenceWatchTrigger() {
  assertAdmin_();
  uninstallDqeSilenceWatchTrigger_();
  recordTriggerInstaller_('runDqeSilenceWatch_', false);   // EN-1
  PropertiesService.getScriptProperties().deleteProperty('DQE_SILENCE_WATCH_ENABLED');
  return logStatusReturn_(getDqeSilenceWatchStatus_());
}

/**
 * Admin-run manual sweep (editor or RPC): assesses the previous business day
 * NOW regardless of the enabled flag / weekday gate, and returns what it
 * found without emailing. For "is it broken right now?" spot checks.
 */
function runDqeSilenceCheckNow() {
  assertAdmin_();
  var read = dqeSilenceReadDay_(prevBusinessDayIso_(new Date()));
  return logStatusReturn_({ date: read.date, inconclusive: !!read.inconclusive, depts: read.perDept });
}

// ── Trigger entry point ───────────────────────────────────────────────

function runDqeSilenceWatch_() {
  try {
    var props = PropertiesService.getScriptProperties();
    if (String(props.getProperty('DQE_SILENCE_WATCH_ENABLED') || '') !== 'true') return;

    var dow = parseInt(Utilities.formatDate(new Date(), TZ, 'u'), 10);
    if (dow === 6 || dow === 7) return;
    var todayIso = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    if (typeof isCompanyHoliday_ === 'function' && isCompanyHoliday_(todayIso)) return;

    var targetIso = prevBusinessDayIso_(new Date());
    // SIG-5 (cycle 262, scan F59): the days an earlier run could not read,
    // oldest first, then this run's own. The run used to look at the previous
    // business day only, so a day that read INCONCLUSIVE was skipped for good
    // -- while its message said "the next run re-checks" -- and a two-day dark
    // spell with one unreadable day never reached the two-day threshold.
    var plan = dqeSilencePlan_(dqeSilenceDays_(props.getProperty('DQE_SILENCE_RECHECK'), targetIso)
      .map(function (iso) { return { iso: iso, read: dqeSilenceReadDay_(iso) }; }));
    var stamp = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
    props.setProperty('DQE_SILENCE_WATCH_LAST', stamp);
    if (plan.waiting.length) props.setProperty('DQE_SILENCE_RECHECK', plan.waiting.map(function (d) { return d.iso; }).join(','));
    else props.deleteProperty('DQE_SILENCE_RECHECK');
    // What this run could not settle, said in every outcome below.
    var lostNote = plan.lost.length
      ? '; ' + plan.lost.map(function (d) { return d.iso; }).join(', ') + ' could not be read on the re-check either and is NOT assessed ('
        + plan.lost[plan.lost.length - 1].read.reason + ')' : '';
    var waitNote = plan.waiting.length
      ? '; ' + plan.waiting.map(function (d) { return d.iso; }).join(', ') + ' could not be read ('
        + plan.waiting[plan.waiting.length - 1].read.reason + ') and will be re-checked on the next run' : '';
    if (!plan.assess.length) {
      // A flaky read must not mutate streaks or alert -- the next run re-checks.
      // O-7: prefix-coded INCONCLUSIVE, not "ok (inconclusive ...)": a check
      // that could not read its source is not a healthy check, and the Health
      // classifier paints the `ok` prefix green.
      props.setProperty('DQE_SILENCE_WATCH_LAST_RESULT',
        'INCONCLUSIVE — nothing assessed, state untouched' + waitNote);
      return;
    }

    var prev = {};
    try { prev = JSON.parse(props.getProperty('DQE_SILENCE_STREAKS') || '{}') || {}; }
    catch (e) { prev = {}; }
    var minDays  = parseInt(props.getProperty('DQE_SILENCE_MIN_DAYS'), 10);
    var minCalls = parseInt(props.getProperty('DQE_SILENCE_MIN_CALLS'), 10);
    var res = dqeSilenceAssessDays_(plan.assess, prev, {
      minDays:  isNaN(minDays)  ? DQE_SILENCE_DEFAULT_MIN_DAYS  : minDays,
      minCalls: isNaN(minCalls) ? DQE_SILENCE_DEFAULT_MIN_CALLS : minCalls,
    });
    var last = plan.assess[plan.assess.length - 1];
    var asOf = last.iso;
    var openNote = lostNote + waitNote;

    if (res.alerts.length) {
      // OPS-1 (the IngestWatchdog/PipelineWatch discipline): mark an episode
      // `alerted` only on a CONFIRMED send. The streaks used to be persisted
      // (alerted:true baked in) BEFORE the send, so a MailApp failure -- the
      // quota-exhausted morning the Health page's mail-quota row exists for --
      // or an empty admin list permanently silenced the episode with zero
      // emails sent, while LAST_RESULT claimed "alert emailed". This engine
      // guards the 14-day Call_Legs window, so a silently dropped alert is
      // unrecoverable data loss.
      var sent = dqeSilenceSendAlert_(res.alerts, asOf);
      if (!sent) {
        res.alerts.forEach(function (a) {
          if (res.streaks[a.dept]) res.streaks[a.dept].alerted = false;
        });
      }
      props.setProperty('DQE_SILENCE_STREAKS', JSON.stringify(res.streaks));
      props.setProperty('DQE_SILENCE_WATCH_LAST_RESULT',
        'SILENT ' + res.alerts.length + ' dept(s) as of ' + asOf + ' — '
        + res.alerts.map(function (a) { return a.dept + ' (' + a.days + 'd, ' + a.calls + ' queue calls)'; }).join(', ')
        + (sent ? ' — alert emailed'
                : ' — ALERT EMAIL NOT SENT (no recipients or send failed); will retry next run')
        + openNote);
    } else {
      props.setProperty('DQE_SILENCE_STREAKS', JSON.stringify(res.streaks));
      // B2/ENG-2 (broad-scan 2026-10-12): an ALERTED streak that is still open
      // keeps the outcome bad for the whole episode (IngestWatchdog's
      // "stale (already alerted)" discipline). It used to read `ok` the day
      // after the one email, while per-agent data kept going missing and the
      // ~14-day rebuild window shrank -- green on the page CLAUDE.md calls
      // the trustworthy one -- and counted the dark depts as "under-threshold".
      var dark = Object.keys(res.streaks).filter(function (d) { return res.streaks[d] && res.streaks[d].alerted; }).sort();
      var watching = Object.keys(res.streaks).length - dark.length;
      if (dark.length) {
        props.setProperty('DQE_SILENCE_WATCH_LAST_RESULT',
          'SILENT (already alerted) ' + dark.length + ' dept(s) still dark as of ' + asOf + ' — '
          + dark.map(function (d) {
              var s = res.streaks[d];
              return d + ' (' + s.days + 'd since ' + s.since + ', ' + s.calls + ' queue calls)';
            }).join(', ')
          + (watching ? '; ' + watching + ' under-threshold streak(s) watched' : '') + openNote);
      } else {
        // A day still waiting, or one given up on, is not a clean run.
        props.setProperty('DQE_SILENCE_WATCH_LAST_RESULT',
          (plan.waiting.length ? 'INCONCLUSIVE — ' : (plan.lost.length ? 'WARN — ' : 'ok '))
          + plan.assess.map(function (d) { return d.iso; }).join(', ') + ' (' + last.read.perDept.length + ' depts checked'
          + (watching ? ', ' + watching + ' under-threshold streak(s) watched' : '') + ')' + openNote);
      }
    }
  } catch (e) {
    try {
      PropertiesService.getScriptProperties().setProperty(
        'DQE_SILENCE_WATCH_LAST_RESULT', 'ERROR: ' + (e && e.message ? e.message : e));
    } catch (e2) { /* best-effort */ }
    Logger.log('runDqeSilenceWatch_ failed (best-effort): %s', e);
  }
}

// ── Pure decision core (unit-tested: tests/unit/dqe-silence-watch.test.js) ──

/**
 * PURE (SIG-5). The days to read this run, oldest first, ending in `targetIso`:
 * the ones waiting in DQE_SILENCE_RECHECK, without anything malformed, not
 * before the target, or past the rebuild window. Newest waiting days win the cap.
 */
function dqeSilenceDays_(raw, targetIso) {
  var p = String(targetIso).split('-');
  var floor = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]) - DQE_SILENCE_RECHECK_MAX_AGE_DAYS_, 12))
    .toISOString().slice(0, 10);
  var seen = {};
  var waiting = String(raw || '').split(',').map(function (s) { return s.trim(); }).filter(function (iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso >= targetIso || iso < floor || seen[iso]) return false;
    seen[iso] = true;
    return true;
  }).sort();
  return waiting.slice(-DQE_SILENCE_RECHECK_MAX_).concat([targetIso]);
}

/**
 * PURE (SIG-5). Splits the days read (oldest first) into
 *   assess  - readable, in date order;
 *   waiting - unreadable with nothing later readable: read again next run;
 *   lost    - unreadable, but a LATER day was readable. The streaks move past
 *             it this run, and adding it afterwards could restart or end an
 *             episode out of order, so it is given up on and named.
 */
function dqeSilencePlan_(days) {
  var out = { assess: [], waiting: [], lost: [] };
  var lastReadable = -1;
  days.forEach(function (d, i) { if (!d.read.inconclusive) lastReadable = i; });
  days.forEach(function (d, i) {
    if (!d.read.inconclusive) out.assess.push(d);
    else if (i > lastReadable) out.waiting.push(d);
    else out.lost.push(d);
  });
  return out;
}

/**
 * PURE (SIG-5). dqeSilenceAssess_ over several days in order. An alert is
 * reported once, with the episode's FINAL figures, and only while the episode
 * is still open: a department that went dark and came back within the days
 * read this run is not an alert.
 */
function dqeSilenceAssessDays_(days, prevStreaks, opts) {
  var streaks = prevStreaks || {};
  var fired = {};
  days.forEach(function (d) {
    var r = dqeSilenceAssess_(d.read.perDept, streaks, opts, d.iso);
    streaks = r.streaks;
    r.alerts.forEach(function (a) { fired[a.dept] = a.since; });
  });
  var alerts = Object.keys(fired).filter(function (dept) {
    return streaks[dept] && streaks[dept].alerted && streaks[dept].since === fired[dept];
  }).map(function (dept) {
    var s = streaks[dept];
    return { dept: dept, since: s.since, days: s.days, calls: s.calls };
  });
  return { streaks: streaks, alerts: alerts };
}

/**
 * perDept: [{ dept, qcdCalls, dqeRows }] for ONE assessed day.
 * prevStreaks: { dept: { since, days, calls, alerted } }.
 * Returns { streaks, alerts: [{ dept, since, days, calls }] }.
 *
 * Rules (see the header): DQE rows end an episode; QCD-silent days are no
 * signal; alert fires once per episode when both thresholds pass. `alerted`
 * stays true for the rest of the episode so a growing streak never re-mails.
 */
function dqeSilenceAssess_(perDept, prevStreaks, opts, dateIso) {
  var streaks = {};
  var alerts = [];
  var byDept = {};
  (perDept || []).forEach(function (d) { byDept[d.dept] = d; });

  // Carry forward streaks for depts absent from today's read (dept removed
  // from config mid-episode): no signal, keep state.
  Object.keys(prevStreaks || {}).forEach(function (dept) {
    if (!byDept[dept]) streaks[dept] = prevStreaks[dept];
  });

  (perDept || []).forEach(function (d) {
    var prev = (prevStreaks || {})[d.dept];
    if (d.dqeRows > 0) return;                     // healthy: episode over, entry dropped
    if (!(d.qcdCalls > 0)) {                       // no queue volume: no signal
      if (prev) streaks[d.dept] = prev;
      return;
    }
    // O-8 (broad-scan 2026-09-17): a per-DATE claim. Each streak carries the
    // last assessed date; re-assessing the SAME date (an editor re-run of the
    // handler, or a re-install inside the trigger hour) carries the streak
    // forward unchanged instead of counting the day twice -- which crossed the
    // default 2-day threshold on a one-day episode and emailed an alert the
    // header says must not fire.
    var s;
    if (prev && prev.lastIso === dateIso) {
      s = { since: prev.since, days: prev.days, calls: prev.calls, alerted: !!prev.alerted, lastIso: dateIso };
    } else {
      s = prev
        ? { since: prev.since, days: prev.days + 1, calls: prev.calls + d.qcdCalls, alerted: !!prev.alerted, lastIso: dateIso }
        : { since: dateIso, days: 1, calls: d.qcdCalls, alerted: false, lastIso: dateIso };
    }
    if (!s.alerted && s.days >= opts.minDays && s.calls >= opts.minCalls) {
      s.alerted = true;
      alerts.push({ dept: d.dept, since: s.since, days: s.days, calls: s.calls });
    }
    streaks[d.dept] = s;
  });

  return { streaks: streaks, alerts: alerts };
}

// ── Data reads (one QCD grid + one DAL fetch per run) ─────────────────

/**
 * Reads ONE day and returns { date, perDept: [{dept, qcdCalls, dqeRows}] },
 * or { inconclusive: true, reason } when either source is unreadable --
 * inconclusive must never look like "all healthy" or "all silent".
 */
function dqeSilenceReadDay_(dateIso) {
  var grid;
  try { grid = readQcdGrid_(dateIso, dateIso, { raw: true }); }   // #81: a watchdog sees what happened
  catch (e) { return { inconclusive: true, reason: 'QCD read failed: ' + (e && e.message ? e.message : e) }; }
  if (!grid || grid.missing) return { inconclusive: true, reason: 'QCD Historical Data unavailable' };

  // Per-queue 'Total Calls' volume for the day (INV-50: only that source row
  // is a real total; per-source rows would double-count).
  var callsByQueue = {};
  var values = (grid.empty ? [] : grid.values) || [];
  for (var i = 0; i < values.length; i++) {
    var r = values[i];
    var rowIso = rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], TZ);
    if (rowIso !== dateIso) continue;
    if (String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim() !== 'Total Calls') continue;
    var q = String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
    callsByQueue[q] = (callsByQueue[q] || 0) + (Number(r[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1]) || 0);
  }

  // The day's DQE agent set, through the DAL so it judges the SAME source the
  // dashboard reads (neon when flagged, sheet otherwise; unreachable neon
  // falls back exactly like the cutover readers).
  var rows = null;
  try {
    if (getDqeReadSource_() === 'neon') {
      var neonRows = neonFetchDqeRows_(dateIso, dateIso);
      rows = (typeof neonDqeRowsUsable_ === 'function' && neonDqeRowsUsable_(neonRows))
        ? neonRows : sheetFetchDqeRows_(dateIso, dateIso);
    } else {
      rows = sheetFetchDqeRows_(dateIso, dateIso);
    }
  } catch (e) { return { inconclusive: true, reason: 'DQE read failed: ' + (e && e.message ? e.message : e) }; }
  if (!rows) return { inconclusive: true, reason: 'DQE read returned nothing' };
  var dqeAgents = {};
  var agentCount = 0;
  rows.forEach(function (row) {
    if (!row || !row.agent || dqeAgents[row.agent]) return;
    dqeAgents[row.agent] = true;
    if (!/^(A_Q_[\w&]+|Backup CSR)$/.test(String(row.agent))) agentCount++;   // INV-23 sentinels are not agents
  });
  // F18 (broad-scan 2026-10-14): ZERO agent rows for the whole day is a DQE
  // build that has not landed (or failed, or a reachable-but-empty Neon read,
  // LM2) -- not a per-dept silence. Read as data it marked EVERY mapped dept
  // with queue volume "dark", and two such days emailed admins that the whole
  // company went silent, diagnosed as a caller-ID label change. Operator
  // State #44: an unreadable source is INCONCLUSIVE, never a false alarm.
  if (!agentCount) {
    return { inconclusive: true, reason: 'no DQE agent rows at all for ' + dateIso
      + ' -- the DQE build has not landed (or failed); a whole-day absence is not a per-dept silence' };
  }

  var perDept = [];
  getAllDepartments_().forEach(function (dept) {
    var queues = getDeptQcdQueues_(dept) || [];
    if (!queues.length) return;                    // unmapped dept: nothing to cross-check
    var qcdCalls = 0;
    queues.forEach(function (q) { qcdCalls += callsByQueue[q] || 0; });
    var dqeRows = 0;
    (getRosterForDepartment_(dept).names || []).forEach(function (n) {
      if (dqeAgents[n]) dqeRows++;
    });
    perDept.push({ dept: dept, qcdCalls: qcdCalls, dqeRows: dqeRows });
  });
  return { date: dateIso, perDept: perDept };
}

// ── Alert email ───────────────────────────────────────────────────────

// Returns true ONLY on a confirmed send (OPS-1): the caller marks episodes
// `alerted` off this boolean, so an empty recipient list or a MailApp throw
// must return false -- never claim a send that didn't happen.
function dqeSilenceSendAlert_(alerts, dateIso) {
  var to = getAdminEmails_().join(',');
  if (!to) {
    Logger.log('dqeSilenceSendAlert_: no admin recipients -- alert NOT sent.');
    return false;
  }
  var lines = alerts.map(function (a) {
    return '  • ' + a.dept + ' — silent since ' + a.since + ' (' + a.days
      + ' business day(s), ' + a.calls + ' queue calls with NO agent rows)';
  });
  try {
    sendAppEmail_({
      to: to,
      subject: '[Dashboard] Agent data went dark for ' + alerts.length + ' department(s) — queue still active',
      notice: {
        tone: 'warn', kicker: 'Admin notice · DQE-silence watchdog',
        title: 'Agent data went dark for ' + alerts.length + ' department' + (alerts.length === 1 ? '' : 's'),
        subtitle: 'Queue still taking calls · as of ' + dateIso,
        tiles: [{ label: 'Departments dark', value: String(alerts.length), tone: 'warn' },
                { label: 'As of', value: dateIso },
                { label: 'Raw legs survive', value: '~14 days', sub: 'rebuild window' }],
        list: { title: 'Silent departments', items: alerts.map(function (a) {
          return '<strong>' + appEsc_(a.dept) + '</strong> — silent since ' + appEsc_(a.since) + ' (' + appEsc_(a.days)
            + ' business day(s), ' + appEsc_(a.calls) + ' queue calls with NO agent rows)';
        }) },
        callout: { kicker: 'Why this matters', html: 'This is the Field Ops Power failure shape (2026-06-17): the phone system changed a queue\'s '
          + 'caller-ID label, the pipeline\'s A_Q_* recognizer stopped matching those legs, and per-agent data vanished '
          + 'silently while queue totals kept flowing. Call_Legs source sheets are pruned at ~14 days, so act today.', tone: 'warn' },
        stepsTitle: 'Check, in order',
        steps: [{ head: 'Raw Data col W (Caller ID).', body: 'On an agent-ring leg for the dept\'s queue: does it still contain the A_Q_* token?' },
                { head: 'The roster column.', body: 'DO NOT EDIT!: are the names still exact-matching DQE col C (INV-04)?' },
                { head: 'The phone-system change log.', body: 'For the silent-since date.' }],
        outro: 'One email per episode: this will not re-send unless the department recovers and goes silent again.',
        ctaUrl: appDashUrl_('#/admin/health'), ctaLabel: 'Open System Health',
        footerHtml: 'Sent by the DQE-silence watchdog (Operator State #44).',
      },
      body: 'As of ' + dateIso + ', these departments\' queues are taking calls '
        + '(QCD volume) while ZERO DQE agent rows match their roster:\n\n'
        + lines.join('\n') + '\n\n'
        + 'This is the Field-Ops-Power failure shape (2026-06-17): the phone system '
        + 'changed a queue\'s caller-ID label, the pipeline\'s A_Q_* recognizer '
        + 'stopped matching those legs, and per-agent data vanished silently while '
        + 'queue totals kept flowing.\n\n'
        + 'Check, in order:\n'
        + '  1. Raw Data col W (Caller ID) on an agent-ring leg for the dept\'s queue '
        + '— does it still contain the A_Q_* token?\n'
        + '  2. The dept\'s roster column in DO NOT EDIT! (names still exact-matching '
        + 'DQE col C?)\n'
        + '  3. The phone-system change log for the silent-since date.\n\n'
        + 'Call_Legs source sheets are pruned at ~14 days — per-agent history for '
        + 'silent days can only be rebuilt while the raw legs survive, so act today.\n\n'
        + 'One email per episode: this will not re-send unless the department '
        + 'recovers and goes silent again.\n\nTime: ' + new Date(),
    });
    return true;
  } catch (e) {
    Logger.log('dqeSilenceSendAlert_: send FAILED (%s) -- episode stays un-alerted for retry.',
      (e && e.message) || e);
    return false;
  }
}

// ── Status / trigger lifecycle ────────────────────────────────────────

function getDqeSilenceWatchStatus_() {
  var props = PropertiesService.getScriptProperties();
  var installed = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'runDqeSilenceWatch_';
  });
  var streaks = {};
  try { streaks = JSON.parse(props.getProperty('DQE_SILENCE_STREAKS') || '{}') || {}; } catch (e) {}
  return {
    enabled:    String(props.getProperty('DQE_SILENCE_WATCH_ENABLED') || '') === 'true',
    installed:  installed,
    lastRun:    props.getProperty('DQE_SILENCE_WATCH_LAST') || '',
    lastResult: props.getProperty('DQE_SILENCE_WATCH_LAST_RESULT') || '',
    streaks:    streaks,
  };
}

function installDqeSilenceWatchTrigger_() {
  uninstallDqeSilenceWatchTrigger_();
  var hour = parseInt(PropertiesService.getScriptProperties().getProperty('DQE_SILENCE_HOUR'), 10);
  if (isNaN(hour) || hour < 0 || hour > 23) hour = DQE_SILENCE_DEFAULT_HOUR;
  ScriptApp.newTrigger('runDqeSilenceWatch_').timeBased().atHour(hour).everyDays(1).create();
}

function uninstallDqeSilenceWatchTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runDqeSilenceWatch_') ScriptApp.deleteTrigger(t);
  });
}
