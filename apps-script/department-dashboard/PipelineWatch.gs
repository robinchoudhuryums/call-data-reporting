/**
 * Pipeline-failure watchdog (optional, admin-toggled). Testing-feedback #3.
 *
 * The System Health page ("Recent pipeline step failures") and the Overview
 * Pipeline Health banner surface pipeline FAILURE rows PASSIVELY -- an admin
 * only sees them if they happen to open the dashboard. This watchdog PUSHES
 * them: an hourly time trigger scans the `Pipeline Health` sheet for rows with
 * status `failure` newer than a stored watermark and emails the admins a digest
 * of the new failures. So a mid-import step failure (a `:DQE` / `:QCD` / `:neon`
 * mirror error, a `buildDQE` throw, a `neonMirror:gave-up`, ...) reaches an
 * admin's inbox without anyone opening the dashboard.
 *
 * It COMPLEMENTS the ingest-failure watchdog (IngestWatchdog.gs): that one
 * pushes STALENESS (no fresh DQE build landed at all); this one pushes explicit
 * FAILURE rows (a step ran and errored). Both are pull-vs-push companions to the
 * passive banner.
 *
 * Dedup / no-spam:
 *  - A watermark (`PIPELINE_WATCH_LAST_TS`, epoch ms) advances past every row
 *    examined, so each failure row is alerted AT MOST ONCE and a later success
 *    row can't re-surface an old failure (Pipeline Health is append-only +
 *    chronological, so a new failure always has a later timestamp).
 *  - All new failures since the last run are batched into ONE email.
 *  - The FIRST run (no watermark) establishes the baseline SILENTLY -- it never
 *    blasts the backlog of historical failures at install time.
 *
 * Gating + safety:
 *  - No-ops cheaply (a property read) when `PIPELINE_WATCH_ENABLED` != 'true'.
 *  - Runs hourly, but looks at nothing on a weekend or company holiday
 *    (WKE-1, owner 2026-12-29): the watermarks stay put, so the first run of
 *    the next working day emails everything since in one message.
 *  - Best-effort: the trigger entry point never throws. On a mail-send failure
 *    the watermark is LEFT UN-advanced so the same failures retry next run
 *    (the OPS-1 "arm only on a confirmed send" discipline).
 *
 * Scope: reuses script.scriptapp (trigger management) + script.send_mail
 * (already present, INV-31). No new OAuth scope.
 *
 * Operator setup (editor-run, admin):
 *   installPipelineWatchTrigger()    // sets PIPELINE_WATCH_ENABLED + installs trigger
 *   uninstallPipelineWatchTrigger()  // removes trigger + clears the flag
 *   getPipelineWatchStatus()         // read current state
 * Tunable Script Property:
 *   PIPELINE_WATCH_SCAN_ROWS  (default 300; tail of Pipeline Health scanned per run)
 */

var PIPELINE_WATCH_DEFAULT_SCAN_ROWS = 300;
var PIPELINE_WATCH_MAX_EMAIL_ROWS = 25;   // cap the digest body (a burst can be large)
// R7 (G-1): the read-back streak must reach this many consecutive failures
// before the watchdog emails -- a single blip self-heals via
// clearNeonReadFailure_ and shouldn't page anyone.
var PIPELINE_WATCH_READBACK_MIN_STREAK = 3;

// ── Public (admin-gated) API ──────────────────────────────────────────

/** Admin-only status read. */
function getPipelineWatchStatus() {
  assertAdmin_();
  return logStatusReturn_(getPipelineWatchStatus_());
}

/** Admin-only: enable + install the watchdog trigger. Returns status. */
function installPipelineWatchTrigger() {
  assertAdmin_();
  PropertiesService.getScriptProperties().setProperty('PIPELINE_WATCH_ENABLED', 'true');
  installPipelineWatchTrigger_();
  recordTriggerInstaller_('runPipelineWatch_', true);   // EN-1
  return logStatusReturn_(getPipelineWatchStatus_());
}

/** Admin-only: uninstall the trigger + clear the enabled flag. Returns status. */
function uninstallPipelineWatchTrigger() {
  assertAdmin_();
  uninstallPipelineWatchTrigger_();
  recordTriggerInstaller_('runPipelineWatch_', false);   // EN-1
  var props = PropertiesService.getScriptProperties();
  props.deleteProperty('PIPELINE_WATCH_ENABLED');
  return logStatusReturn_(getPipelineWatchStatus_());
}

// ── Trigger entry point ───────────────────────────────────────────────

/**
 * Time-driven target (underscore-suffixed so google.script.run can't reach it;
 * ScriptApp dispatch still calls it by name). Best-effort: never throws.
 */
function runPipelineWatch_() {
  if (isNonWorkingDay_()) return;   // WKE-1: nothing is lost -- no watermark moves
  // Gap #3: piggyback the hourly cadence for the count-only pending-review
  // ping (Escalations.gs; its OWN NOTIFY_PENDING_REVIEW flag, default off --
  // a no-op unless explicitly enabled). Dispatched FIRST because the
  // pipeline scan below has several early returns (disabled / empty sheet /
  // baseline / no failures) that must not starve it; itself best-effort.
  try {
    if (typeof escPendingReviewPing_ === 'function') escPendingReviewPing_();
  } catch (pe) {
    Logger.log('escPendingReviewPing_ dispatch failed: ' + (pe && pe.message ? pe.message : pe));
  }
  try {
    var props = PropertiesService.getScriptProperties();
    if (String(props.getProperty('PIPELINE_WATCH_ENABLED') || '') !== 'true') return;

    // R7 (G-1): two property-backed signals ride the same hourly cadence --
    // a NeonBackup run that didn't end 'ok', and a sustained Neon read-back
    // failure streak (NEON_READ_LAST_ERROR). Each alerts once per episode
    // (its own marker property), and markers advance only on a CONFIRMED
    // send (OPS-1). Computed up front so the pipeline scan's early returns
    // can still dispatch an aux-only email.
    var aux = pipelineWatchAuxDecide_({
      backupResult: props.getProperty('NEON_BACKUP_LAST_RESULT'),
      backupAt:     props.getProperty('NEON_BACKUP_LAST'),
      backupMark:   props.getProperty('PIPELINE_WATCH_BACKUP_MARK'),
      readErrRaw:   props.getProperty('NEON_READ_LAST_ERROR'),
      readMark:     props.getProperty('PIPELINE_WATCH_READBACK_MARK'),
      minStreak:    PIPELINE_WATCH_READBACK_MIN_STREAK,
    });

    var scanRows = pipelineWatchScanRows_(props.getProperty('PIPELINE_WATCH_SCAN_ROWS'));
    var rows = pipelineWatchReadRows_(scanRows);
    if (!rows.length) { pipelineWatchAuxDispatch_(props, aux); return; }   // empty / missing sheet

    var lastTsRaw = props.getProperty('PIPELINE_WATCH_LAST_TS');
    var firstRun = (lastTsRaw == null || lastTsRaw === '');
    var sinceMs = firstRun ? null : (parseFloat(lastTsRaw) || 0);
    // EN-6 (broad-scan 2026-10-01): the watermark is the newest timestamp seen,
    // but Pipeline Health has SEVERAL writers (cdr-import, cdr-report, this
    // project), so a failure row can land AFTER a newer row with an OLDER
    // timestamp -- it then sat behind the watermark and was never emailed.
    // Each run re-examines PIPELINE_WATCH_LOOKBACK_MS_ behind the watermark and
    // skips rows it already emailed (PIPELINE_WATCH_SEEN, keyed ts|step).
    // SEED mode -- the baseline run, or the first run after this deploy (no
    // key store yet): no overlap this run, and every failure already inside
    // the window is recorded as handled, so neither the pre-install backlog
    // nor rows the previous version already emailed go out again.
    var seedMode = firstRun || props.getProperty('PIPELINE_WATCH_SEEN') == null;
    var seen = seedMode ? {} : pipelineWatchSeenRead_(props);
    var lookbackMs = seedMode ? 0 : PIPELINE_WATCH_LOOKBACK_MS_;
    var lookFromMs = firstRun ? null : Math.max(0, sinceMs - lookbackMs);

    // O-6: the fixed tail read + watermark-advance pair silently skipped rows.
    // If the OLDEST examined row is still newer than the watermark AND the
    // read came back clipped (exactly the requested row count), failures may
    // sit between the watermark and the window top -- a retry storm (the LM1
    // class that logs >300 rows in one interval) would evict them, and
    // advancing the watermark below then silenced them FOREVER. Widen the
    // read x4 (the F-20 tail-scan pattern) until the window reaches the
    // watermark or the whole sheet, bounded at 3 widenings (x64 = 19,200
    // rows -- far beyond any real storm).
    var widenGuard = 0;
    while (pipelineWatchTailClipped_(rows, scanRows, lookFromMs) && widenGuard < 3) {   // EN-6: the overlap too
      scanRows = scanRows * 4;
      rows = pipelineWatchReadRows_(scanRows);
      widenGuard++;
    }

    var scan = pipelineWatchScan_(rows, sinceMs, { lookbackMs: lookbackMs, seen: seen });
    var seedRows = seedMode ? rows.filter(function (row) {
      return row && isFinite(row.tsMs) && String(row.status || '').toLowerCase() === 'failure'
        && scan.newFailures.indexOf(row) === -1;
    }) : [];

    if (firstRun) {
      // Baseline: record the newest row so future runs only alert on rows that
      // land AFTER install. Never email the historical backlog. The "ok " prefix
      // keeps the System Health outcome row green (OPS-8: its classifier paints
      // amber on a "fail"/"error" substring UNLESS the result starts with "ok").
      pipelineWatchRecord_(props, scan.maxTsMs, 'ok (baseline established)');
      pipelineWatchSeenWrite_(props, seen, seedRows, scan.maxTsMs);   // EN-6 seed
      pipelineWatchAuxDispatch_(props, aux);   // R7 (G-1): aux signals still fire
      return;
    }

    if (!scan.newFailures.length) {
      // Advance past the examined rows so they aren't rescanned; no email. "ok "
      // prefix so the healthy "no new failures" line doesn't read as a warning
      // via the OPS-8 "failures" substring.
      // OD-7 (broad-scan 2026-09-17): a FAILURE row whose Timestamp cannot be
      // parsed can be neither deduped nor emailed, and used to vanish behind
      // "ok (no new failures)". It is a real state (a reformatted / pasted
      // Timestamp column), so it leads the outcome with its own prefix and the
      // Health classifier paints it amber until the column is fixed.
      pipelineWatchRecord_(props, Math.max(sinceMs, scan.maxTsMs),
        scan.unparseableFailures
          ? ('UNPARSEABLE ' + scan.unparseableFailures + ' failure row(s) have no readable Timestamp '
             + '-- cannot dedup or alert on them; fix the Pipeline Health Timestamp column (OD-7)')
          : 'ok (no new failures)');
      pipelineWatchSeenWrite_(props, seen, seedRows, Math.max(sinceMs, scan.maxTsMs));   // EN-6: prune (+ seed)
      pipelineWatchAuxDispatch_(props, aux);   // R7 (G-1): aux signals still fire
      return;
    }

    // R7 (G-1): fold any aux alerts into the same failure digest email.
    // EN-6: unparseable failure rows ride the same email (and the outcome) --
    // they were reported only on the no-new-failures path.
    var mailAux = aux.alerts.slice();
    if (scan.unparseableFailures) {
      mailAux.push('Pipeline Health -- ' + scan.unparseableFailures + ' failure row(s) have no readable '
        + 'Timestamp, so they cannot be deduped or listed above; fix the Timestamp column (OD-7).');
    }
    var sent = notifyPipelineFailures_(scan.newFailures, mailAux);
    if (sent) {
      pipelineWatchAuxCommit_(props, aux);   // markers advance only on a confirmed send
      pipelineWatchRecord_(props, Math.max(sinceMs, scan.maxTsMs),
        scan.newFailures.length + ' failure(s) emailed'
        + (scan.unparseableFailures ? '; plus ' + scan.unparseableFailures + ' UNPARSEABLE failure row(s) (OD-7)' : ''));
      pipelineWatchSeenWrite_(props, seen, seedRows.concat(scan.newFailures), Math.max(sinceMs, scan.maxTsMs));   // EN-6
    } else {
      // OPS-1: mail failed -- DON'T advance the watermark, so the same failures
      // (plus any newer ones) retry on the next run instead of being silenced.
      try {
        props.setProperty('PIPELINE_WATCH_LAST', new Date().toISOString());
        props.setProperty('PIPELINE_WATCH_LAST_RESULT',
          scan.newFailures.length + ' failure(s) -- email send FAILED, will retry next run');
      } catch (pe) { /* best-effort */ }
    }
  } catch (e) {
    Logger.log('runPipelineWatch_ failed: ' + (e && e.message ? e.message : e));
    // O-4 (broad-scan 2026-09-17): record the throw -- see IngestWatchdog.gs.
    // The watermark is NOT touched (nothing was examined), so the next run
    // still sees every failure this one missed.
    try {
      var propsErr = PropertiesService.getScriptProperties();
      propsErr.setProperty('PIPELINE_WATCH_LAST', new Date().toISOString());
      propsErr.setProperty('PIPELINE_WATCH_LAST_RESULT',
        'FAILED (threw before scanning): ' + (e && e.message ? e.message : e));
    } catch (pe) { /* best-effort */ }
  }
}

function pipelineWatchRecord_(props, watermarkMs, result) {
  try {
    // R8-A6: never persist a ZERO watermark. pipelineWatchScan_ returns
    // maxTsMs=0 when no scanned row had a parseable timestamp (e.g. a
    // locale-formatted Timestamp column Date.parse can't read); storing
    // '0' would make the NEXT run treat 0 as a real watermark
    // (sinceMs==null is false), flagging every historical failure row as
    // "new" -- one email blast of the whole backlog, violating the
    // baseline-never-blasts contract. Leaving the property unset keeps the
    // next run in baseline mode instead.
    if (watermarkMs != null && isFinite(watermarkMs) && watermarkMs > 0) {
      props.setProperty('PIPELINE_WATCH_LAST_TS', String(watermarkMs));
    }
    props.setProperty('PIPELINE_WATCH_LAST', new Date().toISOString());
    props.setProperty('PIPELINE_WATCH_LAST_RESULT', result);
  } catch (pe) { /* best-effort */ }
}

// EN-6: how far behind the watermark each run re-examines (another project's
// out-of-order append), and the seen-key store that keeps it from re-emailing.
var PIPELINE_WATCH_LOOKBACK_MS_ = 2 * 3600 * 1000;
var PIPELINE_WATCH_SEEN_MAX_ = 200;
// ENG-3 (broad-scan 2026-10-12): the BYTE bound, the LOGIN_NOTIFY_SEEN rule.
// 200 keys of `<13-digit ms>|<step>` come to ~11-13 KB -- past the ~9 KB
// per-value limit -- so a failure burst made the write throw and the next run
// re-emailed the whole burst. Oldest keys go first.
var PIPELINE_WATCH_SEEN_MAX_BYTES_ = 8000;

/** EN-6: one failure row's identity -- its timestamp and step. */
function pipelineWatchKey_(r) {
  return String(r.tsMs) + '|' + String(r.step || '');
}

/** EN-6: the emailed-key set ({key: tsMs}); {} on absent / unreadable. */
function pipelineWatchSeenRead_(props) {
  try {
    var o = JSON.parse(props.getProperty('PIPELINE_WATCH_SEEN') || '{}');
    return (o && typeof o === 'object') ? o : {};
  } catch (e) { return {}; }
}

/** EN-6: adds `emailed` keys, drops keys older than the lookback behind
 *  `watermarkMs` (they can never be re-examined), caps the size. */
function pipelineWatchSeenWrite_(props, seen, emailed, watermarkMs) {
  try {
    var next = {};
    var floor = (watermarkMs || 0) - PIPELINE_WATCH_LOOKBACK_MS_;
    Object.keys(seen || {}).forEach(function (k) { if (Number(seen[k]) > floor) next[k] = Number(seen[k]); });
    (emailed || []).forEach(function (r) { if (r && isFinite(r.tsMs)) next[pipelineWatchKey_(r)] = r.tsMs; });
    var keys = Object.keys(next).sort(function (a, b) { return next[b] - next[a]; }).slice(0, PIPELINE_WATCH_SEEN_MAX_);
    var out = {};
    keys.forEach(function (k) { out[k] = next[k]; });
    var json = JSON.stringify(out);
    // ENG-3: newest-first `keys`, so dropping from the tail drops the oldest.
    while (keys.length && encodeURIComponent(json).replace(/%[0-9A-F]{2}/gi, 'x').length > PIPELINE_WATCH_SEEN_MAX_BYTES_) {
      delete out[keys.pop()];
      json = JSON.stringify(out);
    }
    props.setProperty('PIPELINE_WATCH_SEEN', json);
  } catch (e) {
    Logger.log('pipelineWatchSeenWrite_: not saved (%s) -- the overlap may re-email a row once.', (e && e.message) || e);
  }
}

/**
 * O-6 pure predicate (unit-tested): TRUE when the tail read is CLIPPED (came
 * back with exactly the requested row count, so older rows exist beyond the
 * window top) AND the oldest examined row is still newer than the watermark --
 * i.e. there may be unexamined rows the watermark hasn't cleared. First-run
 * baselines (sinceMs null/0) never widen: the baseline intentionally ignores
 * the backlog.
 */
function pipelineWatchTailClipped_(rows, requestedRows, sinceMs) {
  if (sinceMs == null || !(sinceMs > 0)) return false;
  if (!rows || rows.length < requestedRows) return false;   // whole sheet already read
  var oldest = rows[0] && rows[0].tsMs;
  return oldest != null && isFinite(oldest) && oldest > sinceMs;
}

/**
 * Pure scan (unit-tested): given Pipeline Health rows (each with a numeric
 * `tsMs`, `status`, ...) and a watermark `sinceMs` (or null on the first run),
 * returns the FAILURE rows newer than the watermark (ascending by time, for a
 * readable email) plus `maxTsMs` = the newest timestamp across ALL rows (so the
 * caller can advance past successes too). `sinceMs === null` yields no failures
 * (first-run baseline) while still computing `maxTsMs`.
 */
// TOOL-2 (owner 2026-10-12, broad-scan Batch 4): the two daily export steps
// tag a failure that is just Neon being unreachable (cdr-report's
// EXPORT_NEON_UNREACHABLE_TAG_ -- cross-file-pins keeps the literals equal).
// That is the expected outage -- the capture's own rows already report it --
// so it is not emailed; every OTHER export failure (a SQL error, the cell cap)
// still is. The Health page shows both.
var PIPELINE_WATCH_QUIET_TAG_ = 'Neon unreachable (expected; copy kept): ';
var PIPELINE_WATCH_QUIET_STEPS_ = { inboundExport: true, outboundExport: true };
// PIPE-2: a paused / stopped bulk run's gap row is shown on the Health page
// (red until the run completes) but not emailed -- the operator is at the
// pause alert, and a routine run pauses every ~15 min.
var PIPELINE_WATCH_QUIET_ALWAYS_ = { 'bulkBackfill:paused': true };
function pipelineWatchQuietFailure_(r) {
  if (r && PIPELINE_WATCH_QUIET_ALWAYS_[String(r.step || '')]) return true;
  return !!(r && PIPELINE_WATCH_QUIET_STEPS_[String(r.step || '')]
    && String(r.notes || '').indexOf(PIPELINE_WATCH_QUIET_TAG_) === 0);
}

function pipelineWatchScan_(rows, sinceMs, opts) {
  var maxTsMs = (sinceMs == null) ? 0 : sinceMs;
  var newFailures = [];
  // EN-6: with opts.lookbackMs, a failure up to that far BEHIND the watermark
  // is still new unless its key is in opts.seen (already emailed).
  var lookbackMs = (opts && opts.lookbackMs) || 0;
  var seen = (opts && opts.seen) || {};
  var floorMs = (sinceMs == null) ? null : sinceMs - lookbackMs;
  var unparseableFailures = 0;   // OD-7: failure rows with no usable timestamp
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var ts = r.tsMs;
    if (ts != null && isFinite(ts) && ts > maxTsMs) maxTsMs = ts;
    if (sinceMs == null) continue;   // baseline run: never flag failures
    if (ts == null || !isFinite(ts)) {   // no usable timestamp -> can't dedup
      if (String(r.status || '').toLowerCase() === 'failure') unparseableFailures++;
      continue;
    }
    if (ts <= floorMs) continue;
    if (String(r.status || '').toLowerCase() !== 'failure') continue;
    if (pipelineWatchQuietFailure_(r)) continue;   // TOOL-2: the expected export outage
    if (ts <= sinceMs && seen[pipelineWatchKey_(r)]) continue;   // EN-6: already emailed
    if (ts > sinceMs || !seen[pipelineWatchKey_(r)]) newFailures.push(r);
  }
  newFailures.sort(function (a, b) { return (a.tsMs || 0) - (b.tsMs || 0); });
  return { newFailures: newFailures, maxTsMs: maxTsMs, unparseableFailures: unparseableFailures };
}

/**
 * R7 (G-1) pure decision (unit-tested): which property-backed signals should
 * alert this run, and how the dedup markers should move afterward.
 *
 * Inputs (all raw property strings, null when unset):
 *   backupResult/backupAt - NEON_BACKUP_LAST_RESULT / NEON_BACKUP_LAST
 *   backupMark            - PIPELINE_WATCH_BACKUP_MARK (the backupAt already alerted)
 *   readErrRaw             - NEON_READ_LAST_ERROR (JSON {at,label,message,count})
 *   readMark               - PIPELINE_WATCH_READBACK_MARK ('' unset; set = this streak alerted)
 *   minStreak              - consecutive failures before the read-back alerts
 *
 * Returns { alerts: [line strings], backupMarkNext, readMarkNext } where a
 * markNext of undefined = leave as-is, '' = CLEAR, string = SET. Rules:
 *   backup:   alert once per failed RUN (identity = its NEON_BACKUP_LAST
 *             timestamp); an ok-prefixed result clears the marker.
 *   read-back: alert once per STREAK when count >= minStreak; the marker
 *             clears when the property clears (a successful DQE read).
 */
function pipelineWatchAuxDecide_(s) {
  s = s || {};
  var alerts = [];
  var out = { alerts: alerts, backupMarkNext: undefined, readMarkNext: undefined };

  var br = String(s.backupResult || '');
  if (br && !/^ok\b/i.test(br)) {
    if (s.backupAt && s.backupAt !== s.backupMark) {
      alerts.push('Neon backup — last run did not complete cleanly: ' + br.slice(0, 300)
        + (s.backupAt ? ' (run at ' + s.backupAt + ')' : '')
        + '. These tables have NO sheet fallback (Operator State #28).');
      out.backupMarkNext = s.backupAt;
    }
  } else if (s.backupMark) {
    out.backupMarkNext = '';   // healthy again -> re-arm for the next failed run
  }

  if (s.readErrRaw) {
    var rec = null;
    try { rec = JSON.parse(s.readErrRaw); } catch (e) { rec = null; }
    var count = rec ? (Number(rec.count) || 0) : 0;
    if (count >= (s.minStreak || 1) && !s.readMark) {
      alerts.push('Neon read-back — ' + count + ' consecutive DQE read failure(s); reads are '
        + 'silently falling back to the sheet (last: '
        + ((rec && rec.message) || 'unknown') + ((rec && rec.at) ? ' at ' + rec.at : '')
        + '). Sustained outage serves aging data (Operator State #19).');
      out.readMarkNext = 'alerted@' + count;
    }
  } else if (s.readMark) {
    out.readMarkNext = '';   // streak cleared -> re-arm
  }
  return out;
}

/** Applies the decided marker moves (post-confirmed-send only, OPS-1). */
function pipelineWatchAuxCommit_(props, aux) {
  try {
    var apply = function (key, next) {
      if (next === undefined) return;
      if (next === '') props.deleteProperty(key);
      else props.setProperty(key, next);
    };
    apply('PIPELINE_WATCH_BACKUP_MARK', aux.backupMarkNext);
    apply('PIPELINE_WATCH_READBACK_MARK', aux.readMarkNext);
  } catch (e) { /* best-effort */ }
}

/**
 * Aux-only dispatch for the scan's early-return paths: send the aux alerts as
 * their own email (when any), committing markers only on a confirmed send.
 * Marker CLEARS (healthy-again re-arms) are always safe to apply -- they send
 * nothing -- so a no-alert decision still commits.
 */
function pipelineWatchAuxDispatch_(props, aux) {
  try {
    if (!aux) return;
    if (!aux.alerts.length) { pipelineWatchAuxCommit_(props, aux); return; }
    var sent = notifyPipelineFailures_([], aux.alerts);
    if (sent) pipelineWatchAuxCommit_(props, aux);
  } catch (e) { /* best-effort */ }
}

/**
 * Emails the admins a digest of the new failures (and/or the R7 aux signal
 * alerts -- backup / read-back). Returns TRUE only on a confirmed send
 * (OPS-1); a swallowed MailApp failure / no-admins returns false so the
 * caller leaves the watermark + aux markers un-advanced and retries.
 */
function notifyPipelineFailures_(failures, auxLines) {
  try {
    failures = failures || [];
    auxLines = auxLines || [];
    if (!failures.length && !auxLines.length) return false;
    var to = getAdminEmails_().join(',');
    if (!to) return false;
    var url = PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '';
    var shown = failures.slice(0, PIPELINE_WATCH_MAX_EMAIL_ROWS);
    var lines = shown.map(function (f) {
      return '  • ' + (f.timestamp || '(no time)') + '   ' + (f.step || '(step?)')
           + '   [' + (f.status || 'failure') + ']'
           + (f.notes ? '   — ' + f.notes : '');
    });
    var more = failures.length > PIPELINE_WATCH_MAX_EMAIL_ROWS
      ? ('\n  … and ' + (failures.length - PIPELINE_WATCH_MAX_EMAIL_ROWS) + ' more.') : '';
    var n = failures.length;
    var body = '';
    if (n) {
      body += n + ' new Pipeline Health failure' + (n === 1 ? '' : 's') + ' logged:\n\n'
            + lines.join('\n') + more + '\n\n'
            + 'Each is a pipeline step whose run logged a failure. Investigate via:\n'
            + '  1. System Health (Admin ▾ → Health) — "Recent pipeline step failures"\n'
            + '  2. The cdr-import / cdr-report execution log for the failing step\n'
            + '  3. Pipeline Health sheet (Alerts modal → Pipeline Health)\n';
    }
    if (auxLines.length) {
      body += (n ? '\n' : '') + 'Other monitored signals:\n\n'
            + auxLines.map(function (a) { return '  • ' + a; }).join('\n') + '\n';
    }
    body += (url ? '\nDashboard: ' + url + '\n' : '')
          + '\nOne email per new batch/episode; you will not be re-alerted for these same items.';
    var subject = n
      ? '[Dashboard] Pipeline failure' + (n === 1 ? '' : 's') + ': ' + n + ' new'
        + (auxLines.length ? ' (+' + auxLines.length + ' signal(s))' : '')
      : '[Dashboard] Monitoring signal' + (auxLines.length === 1 ? '' : 's') + ': '
        + auxLines.length + ' new';
    sendAppEmail_({
      to: to, subject: subject, body: body,
      notice: {
        tone: n ? 'bad' : 'neutral', kicker: 'Admin notice · Pipeline watchdog',
        title: n ? (n + ' new pipeline failure' + (n === 1 ? '' : 's')) : (auxLines.length + ' new monitoring signal' + (auxLines.length === 1 ? '' : 's')),
        subtitle: 'One email per new batch; these items will not be re-sent',
        tiles: [{ label: 'New failures', value: String(n), tone: n ? 'bad' : 'neutral' },
                { label: 'Other signals', value: String(auxLines.length) },
                { label: 'Shown', value: shown.length + ' of ' + n }],
        list: n ? { title: 'Failure rows', items: shown.map(function (f) {
          return '<strong>' + appEsc_(f.step || '(step?)') + '</strong> [' + appEsc_(f.status || 'failure') + ']'
            + (f.notes ? ' — ' + appEsc_(f.notes) : '')
            + ' <span style="color:#8a97a4;">' + appEsc_(f.timestamp || '(no time)') + '</span>';
        }).concat(failures.length > PIPELINE_WATCH_MAX_EMAIL_ROWS
          ? ['… and ' + (failures.length - PIPELINE_WATCH_MAX_EMAIL_ROWS) + ' more.'] : []) } : null,
        callout: auxLines.length ? { kicker: 'Other monitored signals', html: auxLines.map(appEsc_).join('<br>'), tone: 'neutral' } : null,
        stepsTitle: n ? 'Investigate via' : '',
        steps: n ? [{ head: 'System Health.', body: 'Admin ▾ → Health → "Recent pipeline step failures" (the classifier flags a step only while its latest outcome is a failure).' },
                    { head: 'The execution log.', body: 'cdr-import / cdr-report → Executions for the failing step.' },
                    { head: 'Pipeline Health sheet.', body: 'Alerts modal → Pipeline Health for the raw rows and notes.' }] : [],
        ctaUrl: appDashUrl_('#/admin/health'), ctaLabel: 'Open System Health',
        footerHtml: 'Sent by the pipeline-failure watchdog (Operator State #32).',
      },
    });
    return true;
  } catch (mailErr) {
    Logger.log('notifyPipelineFailures_ mail failed: ' + mailErr);
    return false;
  }
}

// ── Internals ─────────────────────────────────────────────────────────

/**
 * Reads the last `maxRows` Pipeline Health rows, keeping the RAW timestamp as
 * epoch ms (`tsMs`) for watermark comparison -- unlike Alerts.gs's
 * `readPipelineHealth_`, which formats to a minute-precision string. Returns
 * oldest-first. INV-44 schema: Timestamp | Step | Status | Rows | Duration | Notes.
 */
function pipelineWatchReadRows_(maxRows) {
  var ss = openSpreadsheet_();
  var sheet = ss.getSheetByName(SHEETS.PIPELINE_HEALTH);
  if (!sheet) return [];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var startRow = Math.max(2, lastRow - maxRows + 1);
  var vals = sheet.getRange(startRow, 1, lastRow - startRow + 1,
                            PIPELINE_HEALTH_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var ts = r[0];
    var tsMs = (ts instanceof Date) ? ts.getTime()
             : (ts ? Date.parse(String(ts)) : NaN);
    out.push({
      tsMs:      isFinite(tsMs) ? tsMs : null,
      timestamp: (ts instanceof Date) ? Utilities.formatDate(ts, TZ, 'yyyy-MM-dd HH:mm')
                                       : String(ts || ''),
      step:      String(r[1] || ''),
      status:    String(r[2] || ''),
      rows:      r[3] === '' || r[3] == null ? null : r[3],
      notes:     String(r[5] || ''),
    });
  }
  return out;
}

function pipelineWatchScanRows_(raw) {
  var n = parseInt(raw, 10);
  return (isFinite(n) && n > 0) ? n : PIPELINE_WATCH_DEFAULT_SCAN_ROWS;
}

function installPipelineWatchTrigger_() {
  uninstallPipelineWatchTrigger_();
  ScriptApp.newTrigger('runPipelineWatch_')
    .timeBased()
    .everyHours(1)
    .create();
}

function uninstallPipelineWatchTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runPipelineWatch_') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function getPipelineWatchStatus_() {
  var props = PropertiesService.getScriptProperties();
  var installed = false;
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runPipelineWatch_') { installed = true; break; }
  }
  var lastTs = props.getProperty('PIPELINE_WATCH_LAST_TS');
  return {
    installed:   installed,
    enabled:     String(props.getProperty('PIPELINE_WATCH_ENABLED') || '') === 'true',
    scanRows:    pipelineWatchScanRows_(props.getProperty('PIPELINE_WATCH_SCAN_ROWS')),
    lastRun:     props.getProperty('PIPELINE_WATCH_LAST') || null,
    lastResult:  props.getProperty('PIPELINE_WATCH_LAST_RESULT') || null,
    watermark:   (lastTs != null && lastTs !== '')
                   ? Utilities.formatDate(new Date(parseFloat(lastTs)), TZ, 'yyyy-MM-dd HH:mm')
                   : null,
    adminCount:  getAdminEmails_().length,
  };
}
