/**
 * Neon backup (optional, admin-toggled trigger) — Drive exports of the
 * tables whose ONLY store is Neon.
 *
 * Most historical tables have a sheet primary, so a Neon loss is
 * recoverable by re-mirroring. THREE do not: `escalations`,
 * `escalation_activity`, and `inbound_calls` (incl. the per-call journey
 * JSON). (OPS-5: when CONFIG_SOURCE=neon, the run ALSO snapshots the
 * then-Neon-authoritative dept_config / alert_config / digest_config as
 * <table>-latest.jsonl; while config is sheet-backed the sheet is the
 * backup and they're skipped.) If the Neon account/project is lost, that data is simply gone —
 * and escalations now takes writes from the external team-tools app
 * (INV-55 Phase 2). This trigger exports them to a Drive folder weekly:
 *
 *   - escalations-<YYYY-MM-DD>.jsonl        FULL snapshot per run (rows are
 *     mutable — status/resolution change), trimmed to the newest
 *     NEON_BACKUP_KEEP snapshots (default 8 ≈ two months of weeklies).
 *   - escalation_activity-<YYYY-MM>.jsonl   MONTHLY partitions (append-only
 *     rows): the current month is rewritten each run; a CLOSED month is
 *     skipped only once FINAL -- written at least NB_FINAL_GRACE_DAYS_ after
 *     it closed (ENG-1: the old "file exists -> skip" froze each month at its
 *     last in-month Saturday and never backed up the days after it). A
 *     pre-ENG-1 month too old to rewrite losslessly gets a
 *     <table>-<YYYY-MM>.tail.jsonl supplement instead (nbClosedMonthAction_).
 *     Restore = the month file(s) + its tail file, if any.
 *   - inbound_calls-<YYYY-MM>.jsonl         Same monthly scheme (rows for a
 *     date can be refreshed by a re-import, but only current-ish dates are
 *     ever rewritten, so final closed months are stable).
 *
 * Format: one JSON object per line (row_to_json), which restores cleanly
 * via psql/\copy or a small script. Fetching uses ONE
 * string_agg(row_to_json) round-trip per file — never per-row JDBC
 * iteration (~0.5s/row, the same trap the F1 read-back's json_agg pattern
 * avoids).
 *
 * Folder: the NEON_BACKUP_FOLDER_ID Script Property. When unset, the first
 * run CREATES a Drive folder named "Dashboard Neon Backups" (owned by the
 * trigger installer) and persists its id to the property — no manual step.
 *
 * Requires the `https://www.googleapis.com/auth/drive` scope (NEW —
 * consent per Operator State #9 after deploying) + the dashboard NEON_*
 * props.
 *
 * SHEETS FALLBACK (owner 2026-09-28): some Workspace policies block the Drive
 * permission ("You do not have permission to call DriveApp.createFolder").
 * When Drive is unavailable -- or `NEON_BACKUP_STORE=sheets` forces it -- the
 * SAME run writes the same files into a standing "Dashboard Neon Backups"
 * SPREADSHEET instead (created on first use with the Sheets permission the
 * project already has; id in NEON_BACKUP_SS_ID). Each file is one tab, one
 * JSON line per row, trimmed to its exact size (the allocated-cells budget,
 * Operator State #62); an `_index` tab records when each was written, which
 * stands in for Drive's last-updated date in the closed-month rules. The store
 * adapter exposes the Drive folder's own interface, so every rule below runs
 * unchanged against either. Restore: restoreNeonBackupFile() (either store). Install/uninstall are admin-gated; the trigger target is
 * underscore-suffixed. Best-effort per table: one table's failure never
 * blocks the others, and the run outcome lands in NEON_BACKUP_LAST /
 * NEON_BACKUP_LAST_RESULT (surfaced on the System Health page).
 */

var NEON_BACKUP_FOLDER_NAME  = 'Dashboard Neon Backups';
var NEON_BACKUP_KEEP_DEFAULT = 8;    // escalations snapshots retained
var NEON_BACKUP_HOUR_DEFAULT = 6;    // Saturday, quiet hours (Central)

// ── Public (admin-gated) API ──────────────────────────────────────────

function getNeonBackupStatus() {
  assertAdmin_();
  return logStatusReturn_(getNeonBackupStatus_());
}

function installNeonBackupTrigger() {
  assertAdmin_();
  uninstallNeonBackupTrigger_();
  var hour = nbHour_();
  ScriptApp.newTrigger('runNeonBackup_').timeBased()
    .everyWeeks(1).onWeekDay(ScriptApp.WeekDay.SATURDAY).atHour(hour).create();
  return logStatusReturn_(getNeonBackupStatus_());
}

function uninstallNeonBackupTrigger() {
  assertAdmin_();
  uninstallNeonBackupTrigger_();
  return logStatusReturn_(getNeonBackupStatus_());
}

/** Manual one-shot backup (admin) — run after deploying to seed the folder. */
function runNeonBackupNow() {
  assertAdmin_();
  runNeonBackup_();
  return logStatusReturn_(getNeonBackupStatus_());
}

// ── Trigger entry point ───────────────────────────────────────────────

function runNeonBackup_() {
  var t0 = Date.now();
  var outcomes = [];
  var conn = null;
  var budgetHit = false;   // BU-3
  var leaseToken = null;   // B2/ENG-12
  var overBudget = function () {
    if (!budgetHit && Date.now() - t0 > NB_RUN_BUDGET_MS_) budgetHit = true;
    return budgetHit;
  };
  try {
    // DL-3: a week-sized month window of journey rows can legitimately run long.
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_({ queryTimeoutS: NB_QUERY_TIMEOUT_S_ }) : null;
    if (!conn) {
      nbRecord_('skipped (Neon unreachable/unconfigured)');
      return;
    }
    // B2/ENG-12: the run is the files' one writer -- an inline scrub that
    // arrives meanwhile leaves its ids queued for step 5 below.
    leaseToken = nbLeaseClaim_('backup', NB_LEASE_BACKUP_TTL_S_, 60000, true);
    var store = nbStore_();
    var folder = store.folder;
    outcomes.push('store ' + store.label
      + (store.driveError ? ' (Drive unavailable: ' + String(store.driveError).slice(0, 160) + ')' : ''));
    var nowIso = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    var currentYm = nowIso.slice(0, 7);

    // 1. escalations: full snapshot (mutable rows) + retention trim.
    try {
      var snap = nbFetchAgg_(conn,
        "SELECT COALESCE(string_agg(row_to_json(t)::text, E'\\n'), '') AS j "
        + 'FROM (SELECT * FROM escalations ORDER BY created_at, id) t', []);
      nbWriteFile_(folder, 'escalations-' + nowIso + '.jsonl', snap);
      nbTrimSnapshots_(folder, nbKeep_());
      outcomes.push('escalations ok (' + Math.round(snap.length / 1024) + 'KB)');
    } catch (e1) {
      outcomes.push('escalations FAILED: ' + (e1 && e1.message ? e1.message : e1));
    }

    // 2. EGC-1: BEFORE the monthly tables (it was after them, so a run that
    // spent its budget there never reached these three tiny tables).
    // OPS-5: once CONFIG_SOURCE=neon, the config tables are
    // Neon-authoritative (the sheet stops receiving edits) -- back them up
    // too. Tiny tables: one overwritten <table>-latest.jsonl snapshot per
    // run. Skipped entirely while config is sheet-backed (the sheet IS the
    // backup then).
    if (typeof getConfigSource_ === 'function' && getConfigSource_() === 'neon') {
      var cfgTables = ['dept_config', 'alert_config', 'digest_config'];
      for (var ct = 0; ct < cfgTables.length; ct++) {
        if (overBudget()) { outcomes.push(cfgTables[ct] + ' not reached (run budget)'); continue; }   // BU-3
        try {
          var cfgBody = nbFetchAgg_(conn,
            "SELECT COALESCE(string_agg(row_to_json(t)::text, E'\\n'), '') AS j "
            + 'FROM (SELECT * FROM ' + cfgTables[ct] + ') t', []);
          nbWriteFile_(folder, cfgTables[ct] + '-latest.jsonl', cfgBody);
          outcomes.push(cfgTables[ct] + ' ok');
        } catch (e3) {
          outcomes.push(cfgTables[ct] + ' FAILED: ' + (e3 && e3.message ? e3.message : e3));
        }
      }
    }

    // 3 + 4. Monthly partitions (closed months skipped once written).
    var monthlies = [
      { table: 'escalation_activity', dateCol: 'at',        cast: 'timestamptz', orderBy: 'at, id' },
      { table: 'inbound_calls',       dateCol: 'call_date', cast: 'date',        orderBy: 'call_date, call_id' },
      // P5: outbound_calls has NO sheet primary either (the Option B twin of
      // inbound_calls -- per-call rows past the ~14-day Call_Legs window
      // exist nowhere else, and Caller Lookup + the Outbound report read it),
      // but the capture shipped without joining this registry, so a Neon
      // project loss destroyed all outbound per-call history with the backup
      // trigger armed. The table is auto-created by the capture's first run;
      // until then the catch below reports a clean not-created-yet skip.
      { table: 'outbound_calls',      dateCol: 'call_date', cast: 'date',        orderBy: 'call_date, call_id' },
      // AC-6: direct_calls (the per-call Direct tab list) has no sheet primary
      // either -- the P5 lesson, applied as the capture ships.
      { table: 'direct_calls',        dateCol: 'call_date', cast: 'date',        orderBy: 'call_date, call_id, agent_name, direction' },
    ];
    // BO-1 (owner 2026-12-16): the run budget cuts the LAST tables, so what
    // the previous run did not reach goes first. EGC-1: as a rotation -- see
    // nbMonthlyOrder_.
    var lastBackup = '';
    try { lastBackup = PropertiesService.getScriptProperties().getProperty('NEON_BACKUP_LAST_RESULT') || ''; } catch (eLb) {}
    monthlies = nbMonthlyOrder_(monthlies, lastBackup);
    var journeyDays = nbJourneyDays_();
    for (var m = 0; m < monthlies.length; m++) {
      var spec = monthlies[m];
      if (overBudget()) { outcomes.push(spec.table + ' not reached (run budget)'); continue; }   // BU-3
      try {
        var firstYm = nbMinMonth_(conn, spec.table, spec.dateCol);
        if (!firstYm) { outcomes.push(spec.table + ' empty'); continue; }
        var months = nbMonthsBetween_(firstYm, currentYm);
        var written = 0, skipped = 0, tails = 0, unreached = 0;
        var reuse = { reused: 0, checked: 0 };   // NB-1
        // BU-3: newest first, and stop at the run budget.
        for (var i = months.length - 1; i >= 0; i--) {
          if (overBudget()) { unreached = i + 1; break; }
          var ym = months[i];
          var name = spec.table + '-' + ym + '.jsonl';
          if (ym < currentYm) {
            // ENG-1 (broad-scan 2026-09-23): a closed month is FINAL only once
            // a run has written it at least NB_FINAL_GRACE_DAYS_ after the
            // month closed. The old rule ("closed + file exists -> skip")
            // froze the file from the month's LAST IN-MONTH Saturday, so the
            // days after it (1-7 per month, plus the next-morning ingest of
            // the last day) were never backed up -- and NeonRetention prunes
            // them later. See nbClosedMonthAction_.
            var main = nbMonthMainFile_(folder, spec.table, ym);
            var tailName = spec.table + '-' + ym + '.tail.jsonl';
            var tailFile = nbFirstFile_(folder, tailName);
            var action = nbClosedMonthAction_(ym, {
              lastUpdatedIso: main ? nbFileUpdatedIso_(main) : null,
              tailUpdatedIso: tailFile ? nbFileUpdatedIso_(tailFile) : null,
            }, nowIso, { graceDays: NB_FINAL_GRACE_DAYS_, journeyDays: journeyDays });
            if (action === 'skip') { skipped++; continue; }
            if (action === 'tail') {
              nbWriteMonthTail_(conn, folder, spec, ym, main, tailName);
              tails++;
              continue;
            }
            // 'write' / 'rewrite': fall through to the full-month fetch.
          }
          // OPS-4: fetch the month in ~week-sized windows so no single JDBC
          // getString has to carry a whole month of journey-bearing rows
          // (0.2-6KB each -- monotonic growth was heading for the JDBC/V8
          // string and Drive setContent ceilings). Under the file budget
          // the chunks are joined back into the ONE month file (restore
          // format unchanged); an oversize month is written as
          // <table>-<ym>.partN.jsonl files instead.
          // NB-1: hand the month's existing single file in, so week windows
          // Neon still holds byte-for-byte are not downloaded again.
          var chunks = nbFetchMonthChunks_(conn, spec, ym, nbPriorMonthText_(folder, spec, ym), reuse);
          var total = 0;
          for (var c = 0; c < chunks.length; c++) total += chunks[c].length;
          if (total <= NB_FILE_BUDGET_CHARS) {
            nbWriteFile_(folder, name, chunks.filter(function (s) { return s; }).join('\n'));
            // Symmetry with the parts branch below: if this month was
            // PREVIOUSLY written as parts (a heavier prior run) and now fits a
            // single file (e.g. a re-import shrank it), trash the stale part
            // files so a restore never mixes the new whole-month file with old
            // partN files (= duplicated rows).
            for (var sp = 1; ; sp++) {
              var partIt = folder.getFilesByName(spec.table + '-' + ym + '.part' + sp + '.jsonl');
              if (!partIt.hasNext()) break;
              while (partIt.hasNext()) partIt.next().setTrashed(true);
            }
          } else {
            // OFB-3 (broad-scan 2026-11-09): written LAST PART FIRST, part1
            // last. nbMonthMainFile_ reads part1's date as the whole month's
            // "last written" stamp, so part1 must be the final write: in the
            // old 1..N order a failure after part1 left a closed month whose
            // part1 was dated today -- the next run read it as FINAL, skipped
            // the month forever and reported `ok`, and NeonRetention prunes on
            // an `ok` backup. Now a run that stops short leaves part1 old (or
            // absent), so the month is written again.
            var bodies = chunks.filter(function (s) { return s; });
            var part = bodies.length;
            for (var c2 = bodies.length - 1; c2 >= 0; c2--) {
              nbWriteFile_(folder, spec.table + '-' + ym + '.part' + (c2 + 1) + '.jsonl', bodies[c2]);
            }
            // Remove a stale single-file version so a restore never mixes
            // an old whole-month file with the new parts.
            var oldIt = folder.getFilesByName(name);
            while (oldIt.hasNext()) oldIt.next().setTrashed(true);
            // R8-E1: ALSO trash higher-numbered parts from a heavier prior
            // run of this same month. If a re-import shrank the month from
            // 4 parts to 3, the stale part4 kept old (possibly deleted)
            // rows; once the month closed, the part1 existence check froze
            // it in the archive forever -- a restore then duplicated /
            // resurrected rows, defeating exactly the mixing guarantee the
            // two cleanup passes above exist for.
            for (var xp = part + 1; ; xp++) {
              var staleIt = folder.getFilesByName(spec.table + '-' + ym + '.part' + xp + '.jsonl');
              if (!staleIt.hasNext()) break;
              while (staleIt.hasNext()) staleIt.next().setTrashed(true);
            }
          }
          // ENG-1: a full-month file now holds every row the tail file held,
          // so a stale tail would duplicate rows on restore.
          var staleTail = folder.getFilesByName(spec.table + '-' + ym + '.tail.jsonl');
          while (staleTail.hasNext()) staleTail.next().setTrashed(true);
          written++;
        }
        outcomes.push(spec.table + (unreached ? ' partial (' : ' ok (') + written + ' month file(s) written, '
          + (tails ? tails + ' closed-month tail(s) written, ' : '')
          + skipped + ' closed skipped'
          + (unreached ? ', ' + unreached + ' older month(s) not reached -- run budget' : '')
          + (reuse.reused ? ', ' + reuse.reused + ' of ' + reuse.checked + ' week window(s) unchanged, not re-read' : '')
          + ')');
      } catch (e2) {
        var m2 = (e2 && e2.message ? e2.message : String(e2));
        // P5: a per-call table not created yet (outbound_calls before the
        // capture's first run) is a clean SKIP, not a backup failure -- the
        // ncMissingTableError_ distinction NeonCoverage draws for the same
        // reason. Every other error stays a loud FAILED outcome.
        // O-5: anchored like ncMissingTableError_ -- `column "x" does not
        // exist` (schema drift) is a real failure, not a not-yet-created table.
        if (/relation "[^"]*" does not exist/i.test(m2)) {
          outcomes.push(spec.table + ' skipped (table not created yet — the capture creates it on first run)');
        } else {
          outcomes.push(spec.table + ' FAILED: ' + m2);
        }
      }
    }

    // 5. ESC-D8: retry the scrub of deleted escalations -- AFTER the monthly
    // files, so a closed month the scrub had to defer has just been finalized.
    // Reported in the outcome but never FAILED: a backup that is complete is
    // still ok (the ENG-2 retention gate keys on it); the pending scrub has its
    // own Health row.
    if (nbScrubQueue_().ids.length) {
      if (overBudget()) {
        outcomes.push('scrub not reached (run budget)');
      } else {
        var sr = nbScrubPending_(leaseToken);
        outcomes.push(sr.status === 'ok'
          ? 'scrub ok (' + sr.lines + ' row(s) of deleted escalations removed from ' + sr.files + ' file(s))'
          : 'scrub pending (' + sr.pending + ' deleted escalation id(s) still in the backups)');
      }
    }

    // RO-1: say once that the workbook filled and a new one took over.
    var ro = (typeof folder.rolledOver === 'function') ? folder.rolledOver() : null;
    if (ro) {
      outcomes.push('rollover: workbook ' + ro.oldId + ' was full (' + ro.cause + ') -- new workbook ' + ro.newId
        + ' started, the full one kept read-only as archive 1 of ' + ro.archives + ' (' + NB_SHEETS_ARCHIVE_PROP_ + ')');
    }
    if (store.label === 'sheets' && typeof folder.cellsUsedPct === 'function') {
      var pct = folder.cellsUsedPct();
      if (pct >= NB_SHEETS_WARN_PCT_) {
        outcomes.push('WARNING backup workbook at ' + pct + '% of the 10M-cell cap -- '
          + 'lower NEON_BACKUP_KEEP; a full workbook rolls over to a new one by itself (RO-1)');
      }
    }

    var ms = Date.now() - t0;
    // M1: lead the outcome string with a status token (ok/FAILED). The
    // SystemHealth OPS-8 classifier treats a result as healthy iff it STARTS
    // WITH `ok` (so a designed-normal "...closed skipped" detail doesn't paint
    // the row amber). This summary was `outcomes.join(...)`, which starts with a
    // TABLE NAME and always contains the word "skipped" -- so the backup Health
    // row rendered WARN on every run, incl. fully-successful ones, masking a
    // real outage of the no-sheet-fallback tables. Prefixing a status token
    // (like the total-failure `nbRecord_('FAILED: ...')` path already does)
    // makes the shared classifier correct for backup too.
    var anyFail = outcomes.some(function (o) { return /\bFAILED\b/.test(o); });
    // BU-2 (broad-scan 2026-10-01): a near-cap workbook is not `ok` -- the
    // WARNING detail rode an `ok` prefix, so Health showed it green and the
    // ENG-2 retention gate (which prunes only after an `ok` backup) passed
    // while the next backups were heading for the cell cap. BU-3: a run cut at
    // its budget is PARTIAL. Both are bad prefixes (HEALTH_BAD_PREFIXES_), so
    // the gate holds until a complete, healthy run.
    var anyWarn = outcomes.some(function (o) { return /^WARNING\b/.test(o); });
    var status = anyFail ? 'FAILED' : budgetHit ? 'PARTIAL' : anyWarn ? 'WARN' : 'ok';
    var summary = status + ' | ' + outcomes.join(' | ') + ' | ' + ms + 'ms';
    Logger.log('runNeonBackup_: ' + summary);
    nbRecord_(summary);
  } catch (e) {
    Logger.log('runNeonBackup_ failed: ' + (e && e.message ? e.message : e));
    nbRecord_('FAILED: ' + (e && e.message ? e.message : e));
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
    nbLeaseRelease_(leaseToken);
  }
}

// ── Internals ─────────────────────────────────────────────────────────

/**
 * PURE. BO-1: the monthly tables in run order, from the previous run's
 * outcome: the tables it did NOT REACH, then the one it left PARTIAL, then the
 * rest in their usual order. A clean or unreadable outcome keeps the usual
 * order.
 *
 * EGC-1 (cycle 262, scan F15): the unreached tables keep the order the
 * PREVIOUS RUN had them in, and a partial table goes behind them. Both groups
 * used to be merged and put back in the usual order, so a table big enough to
 * spend the whole budget every run (partial) came first again next time, and
 * the ones behind it were never backed up. This way the queue rotates: each
 * run starts with the table that has waited longest.
 */
function nbMonthlyOrder_(specs, lastResult) {
  var segs = String(lastResult || '').split(' | ').map(function (x) { return x.trim(); });
  var cut = /^PARTIAL\b/.test(segs[0]);
  var rank = function (spec, i) {
    for (var k = 0; k < segs.length; k++) {
      if (segs[k].indexOf(spec.table + ' not reached') === 0) return [0, k];
      if (segs[k].indexOf(spec.table + ' partial (') === 0) return [1, k];
      if (segs[k].indexOf(spec.table + ' ') === 0) return [2, i];
    }
    // Not named by a run that was cut short (the record is capped): it was at
    // the end of the queue, so it was not reached either.
    return cut ? [0, segs.length + i] : [2, i];
  };
  return specs.map(function (s, i) { return { s: s, r: rank(s, i) }; })
    .sort(function (a, b) { return a.r[0] - b.r[0] || a.r[1] - b.r[1]; })
    .map(function (x) { return x.s; });
}

// OPS-4: per-file size budget. Drive setContent has historically
// failed/truncated around ~10MB; stay comfortably under. Months whose
// combined rows exceed this are written as .partN.jsonl files.
var NB_FILE_BUDGET_CHARS = 8 * 1024 * 1024;

// BU-3 (broad-scan 2026-10-01): a WHOLE-RUN budget, under the ~6-minute
// execution ceiling whose kill skips every catch and records nothing (#70).
// A first seed of years of per-call months could hit it. Checked before each
// month file and each table; a run that stops records PARTIAL (a bad prefix,
// so the ENG-2 retention gate holds), and the next run resumes -- closed months
// already written are skipped. Months are taken NEWEST first, so a partial
// seed protects the most recent history first.
var NB_RUN_BUDGET_MS_ = 5 * 60 * 1000;
var NB_QUERY_TIMEOUT_S_ = 30;    // DL-3: per statement, inside NB_RUN_BUDGET_MS_ (NTQ-2: 30 is the platform maximum)

// ENG-1: a closed month's file is final once written at least this many days
// after the month closed -- covers the last day's next-morning ingest and a
// short catch-up. The previous month is therefore rewritten by the first one
// or two Saturday runs of the new month, then frozen.
var NB_FINAL_GRACE_DAYS_ = 3;

/** OPS-4: fetch one month's rows in ~week-sized date windows (4 windows:
 *  1st-8th, 9th-16th, 17th-24th, 25th-1st-of-next). Bounds every JDBC
 *  string to a fraction of the month; each window keeps the same
 *  one-string_agg-round-trip discipline. Returns one string per window
 *  ('' for empty windows). */
function nbFetchMonthChunks_(conn, spec, ym, priorText, stats) {
  var next = nbNextMonth_(ym) + '-01';
  var bounds = [ym + '-01', ym + '-09', ym + '-17', ym + '-25', next];
  var prior = nbSplitPriorWindows_(priorText, spec, bounds);
  var chunks = [];
  for (var w = 0; w < bounds.length - 1; w++) {
    var inner = 'FROM (SELECT * FROM ' + spec.table
      + ' WHERE ' + spec.dateCol + ' >= ?::' + spec.cast
      + ' AND ' + spec.dateCol + ' < ?::' + spec.cast
      + ' ORDER BY ' + spec.orderBy + ') t';
    if (prior) {
      // NB-1: the SAME aggregate the fetch below returns, hashed in Neon, so
      // only 32 characters cross the wire. A match means the window's text
      // in the existing file is byte-identical to what the fetch would bring
      // back, so writing it again changes nothing a restore can see.
      if (stats) stats.checked++;
      var remote = nbFetchAgg_(conn,
        "SELECT md5(COALESCE(string_agg(row_to_json(t)::text, E'\\n'), '')) AS j " + inner,
        [bounds[w], bounds[w + 1]]);
      if (remote && remote === nbMd5Hex_(prior[w])) {
        chunks.push(prior[w]);
        if (stats) stats.reused++;
        continue;
      }
    }
    chunks.push(nbFetchAgg_(conn,
      "SELECT COALESCE(string_agg(row_to_json(t)::text, E'\\n'), '') AS j " + inner,
      [bounds[w], bounds[w + 1]]));
  }
  return chunks;
}

/**
 * NB-1 (Neon usage, 2026-12-11). The text of the month's existing file --
 * its single file, or (EGC-2, FO-261-24) its part files joined in order, which
 * is the same text: a part is one non-empty week window. Null when there is
 * nothing safe to compare against. The weekly
 * run used to download the whole current month (and the just-closed month,
 * during its grace days) every Saturday, although most of its week windows
 * had not changed since the last run -- the largest Neon read of the month.
 *
 * Null (= fetch every window, the old behaviour) for: a timestamptz table
 * (escalation_activity is small, and its window edges fall on the session's
 * midnight, which a date string cannot locate), no file yet, or any read
 * failure. A month above the file budget used to be left out too, so the
 * heaviest months -- the ones this was written for -- were downloaded whole
 * every run. Only the READ is reused: OFB-3's write order (every part again,
 * part1 last) is untouched, and a mixed set of parts (a run that stopped
 * midway) cannot do harm, since a window is reused only when its MD5 matches.
 */
function nbPriorMonthText_(folder, spec, ym) {
  if (!spec || spec.cast !== 'date') return null;
  try {
    var f = nbFirstFile_(folder, spec.table + '-' + ym + '.jsonl');
    if (f) {
      var text = f.getBlob().getDataAsString();
      return typeof text === 'string' ? text : null;
    }
    var parts = [];
    for (var p = 1; ; p++) {
      var pf = nbFirstFile_(folder, spec.table + '-' + ym + '.part' + p + '.jsonl');
      if (!pf) break;
      var body = pf.getBlob().getDataAsString();
      if (typeof body !== 'string') return null;
      if (body) parts.push(body);
    }
    return parts.length ? parts.join('\n') : null;
  } catch (e) {
    return null;
  }
}

/**
 * NB-1. Pure: split a month file's text into its week windows (the file is
 * the windows' non-empty chunks joined by newlines, ordered by
 * spec.orderBy, whose first key is the date column). Boundaries are found by
 * binary search on each line's date. Returns one string per window, or null
 * when the text cannot be split with certainty -- the caller then fetches
 * every window. A wrong split cannot do harm either way: a window is reused
 * only when its MD5 matches Neon's.
 */
function nbSplitPriorWindows_(text, spec, bounds) {
  if (typeof text !== 'string' || !spec || !bounds || bounds.length < 2) return null;
  var lines = text === '' ? [] : text.split('\n');
  var dateOf = function (i) {
    var row = JSON.parse(lines[i]);
    var v = row ? row[spec.dateCol] : null;
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('no date on line ' + i);
    return v;
  };
  try {
    // The file must be in date order for the search to mean anything.
    for (var k = 1; k < lines.length; k++) {
      if (lines[k] === '') return null;
    }
    // First line index whose date is >= iso.
    var firstAtOrAfter = function (iso) {
      var lo = 0, hi = lines.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (dateOf(mid) < iso) lo = mid + 1; else hi = mid;
      }
      return lo;
    };
    if (lines.length && (dateOf(0) < bounds[0] || dateOf(lines.length - 1) >= bounds[bounds.length - 1])) return null;
    var cuts = bounds.map(firstAtOrAfter);
    var out = [];
    for (var w = 0; w < bounds.length - 1; w++) out.push(lines.slice(cuts[w], cuts[w + 1]).join('\n'));
    return out;
  } catch (e) {
    return null;
  }
}

/** NB-1: lowercase hex MD5 of a string's UTF-8 bytes (Postgres md5(text) on a UTF8 database). */
function nbMd5Hex_(str) {
  var cs = (Utilities.Charset && Utilities.Charset.UTF_8) ? Utilities.Charset.UTF_8 : undefined;
  var bytes = cs ? Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(str), cs)
    : Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(str));
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var v = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (v < 16 ? '0' : '') + v.toString(16);
  }
  return hex;
}

/** One-string aggregate fetch (never per-row JDBC iteration). */
function nbFetchAgg_(conn, sql, params) {
  var stmt = conn.prepareStatement(sql);
  for (var i = 0; i < params.length; i++) stmt.setString(i + 1, params[i]);
  var rs = stmt.executeQuery();
  var out = rs.next() ? (rs.getString('j') || '') : '';
  rs.close(); stmt.close();
  // OD-3 (broad-scan 2026-09-17): the monthly backup is the LARGEST read of the
  // month (whole tables incl. journeys) and was unmetered -- in a backup month
  // the egress ranking named `dqe` while the backup was what tripped the cap.
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(out.length, 'backup');
  return out;
}

/** Earliest 'YYYY-MM' present in table.dateCol; null when empty. */
function nbMinMonth_(conn, table, dateCol) {
  var stmt = conn.prepareStatement(
    "SELECT to_char(MIN(" + dateCol + "), 'YYYY-MM') AS j FROM " + table);
  var rs = stmt.executeQuery();
  var ym = rs.next() ? rs.getString('j') : null;
  rs.close(); stmt.close();
  return ym || null;
}

/** Pure: inclusive 'YYYY-MM' list from `fromYm` to `toYm`. */
function nbMonthsBetween_(fromYm, toYm) {
  var out = [];
  var cur = String(fromYm || '');
  var end = String(toYm || '');
  if (!/^\d{4}-\d{2}$/.test(cur) || !/^\d{4}-\d{2}$/.test(end)) return out;
  var guard = 0;
  while (cur <= end && guard++ < 1200) {   // 100 years of months, runaway backstop
    out.push(cur);
    cur = nbNextMonth_(cur);
  }
  return out;
}

/** Pure: 'YYYY-MM' + 1 month. */
function nbNextMonth_(ym) {
  var y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  m++;
  if (m > 12) { m = 1; y++; }
  return y + '-' + (m < 10 ? '0' + m : String(m));
}

/** Pure: ISO 'YYYY-MM-DD' shifted by `n` calendar days (UTC arithmetic, DST-proof). */
function nbAddDaysIso_(iso, n) {
  var p = String(iso || '').split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + (Number(n) || 0)));
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2)
    + '-' + ('0' + d.getUTCDate()).slice(-2);
}

/**
 * ENG-1. Pure: what the backup does with a CLOSED month `ym` (< the current
 * month). `info.lastUpdatedIso` is the Drive last-updated date (script TZ) of
 * the month's file (single or part1; '' when unreadable, null when absent),
 * `info.tailUpdatedIso` the same for its `.tail.jsonl` supplement.
 *
 *   'write'   no file yet -- fetch the whole month (unchanged behaviour).
 *   'skip'    FINAL: the file (or its tail) was written at least
 *             `graceDays` after the month closed, so it saw the last day's
 *             next-morning ingest and any late re-import.
 *   'rewrite' not final, and every row of the month is still inside the
 *             retention journey horizon -- a full rewrite loses nothing.
 *   'tail'    not final, but older rows may already have had `journey`
 *             pruned, so overwriting the file would DESTROY backed-up
 *             journeys. Instead write `<table>-<ym>.tail.jsonl` with only the
 *             rows after the file's last row (the pre-ENG-1 legacy months).
 *
 * `opts.journeyDays` null/absent -> never 'rewrite' (fail toward the
 * lossless 'tail'). Two days of slack cover the prune's UTC CURRENT_DATE vs
 * the script-TZ `todayIso`.
 */
function nbClosedMonthAction_(ym, info, todayIso, opts) {
  info = info || {}; opts = opts || {};
  var grace = parseInt(opts.graceDays, 10);
  if (!isFinite(grace) || grace < 0) grace = NB_FINAL_GRACE_DAYS_;
  if (info.lastUpdatedIso === null || info.lastUpdatedIso === undefined) return 'write';
  var finalOn = nbAddDaysIso_(nbNextMonth_(ym) + '-01', grace);
  if (info.lastUpdatedIso && info.lastUpdatedIso >= finalOn) return 'skip';
  var jd = parseInt(opts.journeyDays, 10);
  if (isFinite(jd) && jd > 2 && (ym + '-01') >= nbAddDaysIso_(todayIso, -(jd - 2))) return 'rewrite';
  if (info.tailUpdatedIso && info.tailUpdatedIso >= finalOn) return 'skip';
  return 'tail';
}

/** The effective retention journey horizon (days), or null when unknown. */
function nbJourneyDays_() {
  try {
    if (typeof neonRetentionSettings_ === 'function') {
      return neonRetentionSettings_(PropertiesService.getScriptProperties()).journeyDays;
    }
  } catch (e) { /* unknown -> the lossless 'tail' path */ }
  return null;
}

function nbFirstFile_(folder, name) {
  var it = folder.getFilesByName(name);
  return it.hasNext() ? it.next() : null;
}

/** The month's single file, else its part1 (OPS-4), else null. */
function nbMonthMainFile_(folder, table, ym) {
  return nbFirstFile_(folder, table + '-' + ym + '.jsonl')
    || nbFirstFile_(folder, table + '-' + ym + '.part1.jsonl');
}

/** Drive last-updated date in script TZ; '' when it cannot be read (= not final). */
function nbFileUpdatedIso_(file) {
  try { return Utilities.formatDate(file.getLastUpdated(), TZ, 'yyyy-MM-dd'); }
  catch (e) { return ''; }
}

/**
 * ENG-1 'tail' action: back up the rows AFTER the month file's last row
 * (the file is ordered by spec.orderBy, so its last line carries the max
 * dateCol) into `<table>-<ym>.tail.jsonl`. Written even when empty -- the
 * file's timestamp is what marks the month final. Restore = month file(s)
 * + tail. Throws (-> the table's FAILED outcome) when the last row cannot
 * be read, rather than guess a cut-off and duplicate or drop rows.
 */
function nbWriteMonthTail_(conn, folder, spec, ym, mainFile, tailName) {
  var last = mainFile;
  if (/\.part1\.jsonl$/.test(mainFile.getName())) {
    for (var p = 2; ; p++) {
      var nextPart = nbFirstFile_(folder, spec.table + '-' + ym + '.part' + p + '.jsonl');
      if (!nextPart) break;
      last = nextPart;
    }
  }
  var lines = String(last.getBlob().getDataAsString() || '').split('\n')
    .filter(function (l) { return l.trim(); });
  var maxVal = null;
  try { maxVal = lines.length ? JSON.parse(lines[lines.length - 1])[spec.dateCol] : null; }
  catch (e) { maxVal = null; }
  if (maxVal === null || maxVal === undefined || maxVal === '') {
    throw new Error('tail for ' + ym + ': cannot read the last row of ' + last.getName());
  }
  var body = nbFetchAgg_(conn,
    "SELECT COALESCE(string_agg(row_to_json(t)::text, E'\\n'), '') AS j "
    + 'FROM (SELECT * FROM ' + spec.table
    + ' WHERE ' + spec.dateCol + ' > ?::' + spec.cast
    + ' AND ' + spec.dateCol + ' < ?::' + spec.cast
    + ' ORDER BY ' + spec.orderBy + ') t',
    [String(maxVal), nbNextMonth_(ym) + '-01']);
  nbWriteFile_(folder, tailName, body);
}

/**
 * Pure: given the folder's escalations snapshot FILE NAMES, returns the
 * ones to trash so only the newest `keep` remain (lexicographic date sort —
 * the ISO date in the name orders correctly).
 */
function nbSnapshotTrimList_(names, keep) {
  var snaps = (names || []).filter(function (n) {
    return /^escalations-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n);
  }).sort().reverse();
  return snaps.slice(Math.max(0, keep));
}

function nbTrimSnapshots_(folder, keep) {
  try {
    var names = [];
    var it = folder.getFiles();
    while (it.hasNext()) names.push(it.next().getName());
    var toTrash = nbSnapshotTrimList_(names, keep);
    for (var i = 0; i < toTrash.length; i++) {
      var fit = folder.getFilesByName(toTrash[i]);
      while (fit.hasNext()) fit.next().setTrashed(true);
    }
  } catch (e) { /* best-effort — retention never fails the backup */ }
}

/** Create-or-overwrite `name` in the folder. */
function nbWriteFile_(folder, name, content) {
  var it = folder.getFilesByName(name);
  if (it.hasNext()) { it.next().setContent(content); return; }
  folder.createFile(name, content, 'text/plain');
}

/**
 * The backup store for this run: { folder, label: 'drive'|'sheets', driveError? }.
 * `NEON_BACKUP_STORE=sheets` forces the Sheets store; otherwise Drive is tried
 * first and ANY failure to reach it (the Workspace Drive-permission block, a
 * trashed folder that cannot be recreated) falls back to Sheets for the whole
 * run -- a backup in a workbook beats no backup.
 *
 * F15 (broad-scan 2026-10-14): once the Sheets workbook HOLDS the history
 * (NEON_BACKUP_SS_ID set) and no Drive folder was ever set, it stays the store.
 * Trying Drive first used to CREATE a fresh, empty folder the first run Drive
 * worked (the owner consented to the scope, a transient error cleared) and
 * switch to it silently: every closed month re-fetched from Neon, the journeys
 * NeonRetention had already nulled gone from the new copy, and restore reading
 * only the new folder -- all recorded as `ok | store drive`. Moving to Drive is
 * now a deliberate `NEON_BACKUP_STORE=drive` (nbScrubStores_ already treated a
 * folderless install as Sheets-active).
 *
 * `opts.noCreate` (restore): never CREATE a store -- an unset id means there is
 * no backup to read, and creating one would also repoint the backup itself.
 */
function nbStore_(opts) {
  opts = opts || {};
  var props = PropertiesService.getScriptProperties();
  var mode = '';
  try {
    mode = String(props.getProperty('NEON_BACKUP_STORE') || '').trim().toLowerCase();
  } catch (e) { mode = ''; }
  var fid = props.getProperty('NEON_BACKUP_FOLDER_ID');
  var sid = props.getProperty('NEON_BACKUP_SS_ID');
  var noStore = function (prop) {
    throw new Error('no backup store exists yet (' + prop + ' is unset), so there is nothing to read -- '
      + 'NOT creating one. Run the backup first, or set ' + prop + ' to the existing store.');
  };
  if (mode === 'sheets') {
    if (opts.noCreate && !sid) noStore('NEON_BACKUP_SS_ID');
    return { folder: nbSheetsFolder_(), label: 'sheets' };
  }
  if (mode !== 'drive' && !fid && sid) return { folder: nbSheetsFolder_(), label: 'sheets' };   // F15
  if (opts.noCreate && !fid) noStore('NEON_BACKUP_FOLDER_ID');
  try {
    return { folder: nbFolder_(), label: 'drive' };
  } catch (e) {
    // B2/ENG-10: a CONFIGURED folder that cannot be used is a failure, never a
    // silent switch -- falling back here would start a second store whose
    // closed months lack the history (and leave the scrub two stores to clean).
    if (e && e.nbConfigured) throw e;
    var msg = (e && e.message) ? e.message : String(e);
    Logger.log('runNeonBackup_: Drive unavailable (' + msg + ') -- using the Sheets backup workbook.');
    return { folder: nbSheetsFolder_(), label: 'sheets', driveError: msg };
  }
}

// ── Sheets store (the Drive fallback) ─────────────────────────────────

var NB_SHEETS_WORKBOOK_NAME_ = 'Dashboard Neon Backups';
var NB_SHEETS_INDEX_TAB_ = '_index';
var NB_WRITING_SUFFIX_RE_ = /~writing$/;   // nbSheetsWriteTab_'s temp tab, swapped in when complete
var NB_CELL_CHARS_ = 45000;          // under Sheets' 50,000-char per-cell cap
var NB_WRITE_BATCH_ROWS_ = 2000;     // bounds each setValues payload
var NB_SHEETS_CELL_CAP_ = 10000000;  // Google's per-workbook cap (ALLOCATED cells, #62)
var NB_SHEETS_WARN_PCT_ = 80;

/** The standing backup workbook, as a Drive-folder-shaped adapter. */
function nbSheetsFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('NEON_BACKUP_SS_ID');
  var ss = null;
  if (id) {
    // BU-1 (broad-scan 2026-10-01): NEVER recreate over a set id. Any openById
    // error -- a transient Sheets failure, or a restore run by an admin who
    // does not own the workbook ("missing ... or you don't have read access"
    // is one message for both) -- used to mint a fresh EMPTY workbook and
    // repoint the property: the history was orphaned, closed months were
    // re-fetched without their already-pruned journeys, and the run still
    // reported ok, so retention kept pruning. Apps Script cannot tell
    // "deleted" from "no access" without the Drive scope this store exists to
    // avoid, so the operator confirms instead (Operator State #28).
    try { ss = SpreadsheetApp.openById(id); }
    catch (e) {
      throw new Error('the backup workbook NEON_BACKUP_SS_ID=' + id + ' could not be opened ('
        + (e && e.message ? e.message : e) + '). NOT recreating it -- a new workbook would orphan '
        + 'the backup history. If it was deleted on purpose, clear NEON_BACKUP_SS_ID and re-run; '
        + 'otherwise run the backup as its owner or retry later.');
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.create(NB_SHEETS_WORKBOOK_NAME_);
    props.setProperty('NEON_BACKUP_SS_ID', ss.getId());
  }
  return nbSheetsChainFor_(ss, nbSheetsArchiveIds_(props, ss.getId()), props);
}

// ── RO-1 (owner 2026-12-16): a full workbook rolls over to a new one ────
//
// A live run failed on every table with "The document cannot be modified.
// Perhaps it has grown too large?" -- the workbook had reached a Google size
// limit while its ALLOCATED-cell count was still under the 80% warning (each
// backup cell holds up to 45,000 characters, so the size limit comes first).
// The Workspace policy blocks Drive, so there was nowhere else to write.
//
// Now a write that fails that way starts a NEW workbook ("Dashboard Neon
// Backups 2", ...) and becomes its retry target. The full one is never
// written again: its id moves to NEON_BACKUP_SS_ARCHIVE (newest first) and it
// stays READABLE, as one layer of the store. A file name resolves to the
// NEWEST layer whose _index names it -- so a closed month already in an
// archive is skipped, not re-fetched (its journeys may be pruned from Neon),
// and restore reads it. Rewriting or trashing a name that lives in an archive
// writes the new copy (or a tombstone, written time -1) to the active
// workbook, which shadows the archive's; the archive's stale tab is deleted
// when Sheets allows it. An archive that cannot be opened FAILS the run (the
// BU-1 rule: hidden history would be re-fetched or left out of a restore).
var NB_SHEETS_ARCHIVE_PROP_ = 'NEON_BACKUP_SS_ARCHIVE';

/** Archive workbook ids, newest first, never the active one. */
function nbSheetsArchiveIds_(props, activeId) {
  var raw = '';
  try { raw = String(props.getProperty(NB_SHEETS_ARCHIVE_PROP_) || ''); } catch (e) { raw = ''; }
  var seen = {};
  return raw.split(',').map(function (x) { return x.trim(); }).filter(function (x) {
    if (!x || x === activeId || seen[x]) return false;
    seen[x] = true;
    return true;
  });
}

/** PURE. Is this write error the workbook being full (size or cell cap)? */
function nbSheetsFullError_(e) {
  var m = String(e && e.message ? e.message : e);
  return /cannot be modified|grown too large|too large|above the limit of 10,?000,?000 cells/i.test(m);
}

/**
 * The layered Sheets store: the active workbook plus its read-only archives,
 * behind the same Drive-folder interface (plus rolledOver() / superseded()).
 */
function nbSheetsChainFor_(activeSs, archiveIds, props) {
  var archives = archiveIds.map(function (id) {
    var ss;
    try { ss = SpreadsheetApp.openById(id); }
    catch (e) {
      throw new Error('the archived backup workbook ' + id + ' (' + NB_SHEETS_ARCHIVE_PROP_ + ') could not be opened ('
        + (e && e.message ? e.message : e) + '). Its months would be fetched again or left out of a restore -- '
        + 'run the backup as its owner, or remove the id from ' + NB_SHEETS_ARCHIVE_PROP_ + ' if it was deleted on purpose.');
    }
    return { id: id, f: nbSheetsFolderFor_(ss, { tombstones: true }) };
  });
  var active = { ss: activeSs, f: nbSheetsFolderFor_(activeSs, { tombstones: archives.length > 0 }) };
  var rolled = null;
  var layers = function () { return [active.f].concat(archives.map(function (a) { return a.f; })); };
  var resolve = function (n) {
    var ls = layers();
    for (var i = 0; i < ls.length; i++) {
      var e = ls[i]._entry(n);
      if (e === undefined) continue;
      if (e < 0) return null;                 // a tombstone hides every older copy
      if (ls[i]._hasTab(n)) return ls[i];
    }
    return null;
  };
  var rollover = function (cause) {
    var oldId = active.ss.getId();
    var ss2 = SpreadsheetApp.create(NB_SHEETS_WORKBOOK_NAME_ + ' ' + (archives.length + 2));
    // Archive list first: a stop between the two writes leaves the old id in
    // both, which nbSheetsArchiveIds_ reads as active -- never an orphan.
    props.setProperty(NB_SHEETS_ARCHIVE_PROP_, [oldId].concat(archives.map(function (a) { return a.id; })).join(','));
    props.setProperty('NEON_BACKUP_SS_ID', ss2.getId());
    archives.unshift({ id: oldId, f: active.f });
    active = { ss: ss2, f: nbSheetsFolderFor_(ss2, { tombstones: true }) };
    rolled = { oldId: oldId, newId: ss2.getId(), archives: archives.length,
               cause: String(cause && cause.message ? cause.message : cause).slice(0, 120) };
    Logger.log('[RO-1] backup workbook ' + oldId + ' is full (' + rolled.cause + ') -- writing to new workbook ' + rolled.newId);
  };
  var write = function (n, c) {
    try { active.f._write(n, c); }
    catch (e) {
      if (rolled || !nbSheetsFullError_(e)) throw e;   // one rollover per run
      rollover(e);
      active.f._write(n, c);
    }
  };
  // Best-effort: a tab Sheets refuses to delete stays behind the newer copy.
  // superseded() finds it again on every later run -- a list kept here lived
  // only as long as this object, which is how a scrub came to report clean.
  var dropArchived = function (layer, n) {
    try { layer._dropTab(n); } catch (e) { Logger.log('[RO-1] archived tab ' + n + ' could not be deleted: ' + (e && e.message ? e.message : e)); }
  };
  var fileObj = function (n, layer) {
    return {
      getName: function () { return n; },
      getLastUpdated: function () { return layer._fileObj(n).getLastUpdated(); },
      getBlob: function () { return layer._fileObj(n).getBlob(); },
      setContent: function (c) {
        var from = layer;
        write(n, c);
        if (from !== active.f) dropArchived(from, n);
        layer = active.f;
      },
      setTrashed: function () {
        if (layer === active.f) { active.f._trash(n); }
        else { active.f._tombstone(n); dropArchived(layer, n); }
      },
    };
  };
  var iter = function (list) {
    var i = 0;
    return { hasNext: function () { return i < list.length; }, next: function () { return list[i++]; } };
  };
  return {
    getId: function () { return active.ss.getId(); },
    getFilesByName: function (n) { var l = resolve(n); return iter(l ? [fileObj(n, l)] : []); },
    createFile: function (n, c) { write(n, c); },
    getFiles: function () {
      var names = {};
      layers().forEach(function (l) { l._names().forEach(function (n) { names[n] = true; }); });
      var out = [];
      Object.keys(names).sort().forEach(function (n) { var l = resolve(n); if (l) out.push(fileObj(n, l)); });
      return iter(out);
    },
    cellsUsedPct: function () { return active.f.cellsUsedPct(); },
    rolledOver: function () { return rolled; },
    // SIG-2 (cycle 262, scan F6): every tab that is PHYSICALLY in a workbook
    // of the chain but is not the copy its name resolves to -- an archive's
    // copy shadowed by a newer one or by a tombstone, whose delete Sheets
    // refused; or a tab no _index names (a write stopped before its swap
    // leaves `<name>~writing`). No reader of the store can reach these, so
    // nothing else ever looks inside them. `match(name)` picks by file name.
    superseded: function (match) {
      var out = [];
      layers().forEach(function (l) {
        l._tabNames().forEach(function (tab) {
          var name = tab.replace(NB_WRITING_SUFFIX_RE_, '');
          if (tab === NB_SHEETS_INDEX_TAB_ || !match(name)) return;
          if (tab === name && resolve(name) === l) return;   // the live copy
          out.push({ tab: tab, workbook: l.getId(), archived: l !== active.f,
                     read: function () { return l._readTab(tab); },
                     drop: function () { l._dropTab(tab); } });
        });
      });
      return out;
    },
  };
}

/**
 * Adapter exposing exactly the Drive folder/file methods runNeonBackup_ and
 * its helpers use (getId, getFilesByName, createFile, getFiles; file getName,
 * getLastUpdated, setContent, setTrashed, getBlob().getDataAsString()), plus
 * cellsUsedPct(). A "file" is a tab; `_index` holds name -> last-written ms.
 */
function nbSheetsFolderFor_(ss, opts) {
  var tombstones = !!(opts && opts.tombstones);   // RO-1: only while archives exist
  var idxSheet = ss.getSheetByName(NB_SHEETS_INDEX_TAB_);
  if (!idxSheet) {
    idxSheet = ss.insertSheet(NB_SHEETS_INDEX_TAB_);
    idxSheet.getRange(1, 1, 1, 2).setValues([['file', 'written (epoch ms)']]);
    // A brand-new workbook's default empty tab only costs cells (#62).
    ss.getSheets().forEach(function (sh) {
      if (sh.getName() !== NB_SHEETS_INDEX_TAB_ && sh.getLastRow() === 0) ss.deleteSheet(sh);
    });
  }
  var index = {};
  var lastIdx = idxSheet.getLastRow();
  if (lastIdx >= 2) {
    idxSheet.getRange(2, 1, lastIdx - 1, 2).getValues().forEach(function (r) {
      if (r[0]) index[String(r[0])] = Number(r[1]) || 0;
    });
  }
  var saveIndex = function () {
    var names = Object.keys(index).sort();
    var rows = [['file', 'written (epoch ms)']].concat(names.map(function (n) { return [n, index[n]]; }));
    var prevLast = idxSheet.getLastRow();
    idxSheet.getRange(1, 1, rows.length, 2).setValues(rows);
    if (prevLast > rows.length) idxSheet.getRange(rows.length + 1, 1, prevLast - rows.length, 2).clearContent();
  };
  var exists = function (name) { return (name in index) && index[name] >= 0 && !!ss.getSheetByName(name); };
  var write = function (name, c) { nbSheetsWriteTab_(ss, name, c); index[name] = Date.now(); saveIndex(); };
  var dropTab = function (name) { var sh = ss.getSheetByName(name); if (sh) ss.deleteSheet(sh); };
  var fileObj = function (name) {
    return {
      getName: function () { return name; },
      getLastUpdated: function () { return new Date(index[name] || 0); },
      setContent: function (c) { write(name, c); },
      setTrashed: function () {
        dropTab(name);
        if (tombstones) index[name] = -1; else delete index[name];
        saveIndex();
      },
      getBlob: function () { return { getDataAsString: function () { return nbSheetsReadTab_(ss, name); } }; },
    };
  };
  var iter = function (list) {
    var i = 0;
    return { hasNext: function () { return i < list.length; }, next: function () { return list[i++]; } };
  };
  return {
    getId: function () { return ss.getId(); },
    getFilesByName: function (n) { return iter(exists(n) ? [fileObj(n)] : []); },
    createFile: function (n, c) { fileObj(n).setContent(c); },
    getFiles: function () { return iter(Object.keys(index).filter(exists).map(fileObj)); },
    cellsUsedPct: function () {
      var cells = 0;
      ss.getSheets().forEach(function (sh) { cells += sh.getMaxRows() * sh.getMaxColumns(); });
      return Math.round(cells / NB_SHEETS_CELL_CAP_ * 100);
    },
    // RO-1 internals for nbSheetsChainFor_.
    _entry: function (name) { return (name in index) ? index[name] : undefined; },
    _hasTab: function (name) { return !!ss.getSheetByName(name); },
    _names: function () { return Object.keys(index); },
    _fileObj: fileObj,
    _write: write,
    _trash: function (name) { fileObj(name).setTrashed(true); },
    _tombstone: function (name) { dropTab(name); index[name] = -1; saveIndex(); },
    _dropTab: dropTab,
    _tabNames: function () { return ss.getSheets().map(function (sh) { return sh.getName(); }); },
    _readTab: function (tab) { return nbSheetsReadTab_(ss, tab); },
  };
}

/**
 * Writes `content` (newline-separated JSON lines) into tab `name`: one line per
 * row, a line longer than one cell continues across columns. Built on a temp
 * tab and swapped in, so a failed write never leaves a half-written file under
 * the real name. Plain-text formatted first: a continuation cell can start
 * with a digit or `=`, which Sheets would otherwise coerce.
 */
function nbSheetsWriteTab_(ss, name, content) {
  var lines = String(content == null ? '' : content).split('\n').filter(function (l) { return l.length; });
  var rows = lines.map(function (l) {
    var parts = [];
    for (var i = 0; i < l.length; i += NB_CELL_CHARS_) parts.push(l.slice(i, i + NB_CELL_CHARS_));
    return parts;
  });
  var width = 1;
  rows.forEach(function (r) { if (r.length > width) width = r.length; });
  var height = Math.max(1, rows.length);
  var tmpName = name + '~writing';
  var stale = ss.getSheetByName(tmpName);
  if (stale) ss.deleteSheet(stale);
  var sh = ss.insertSheet(tmpName);
  nbSheetsSize_(sh, height, width);
  sh.getRange(1, 1, height, width).setNumberFormat('@');
  for (var b = 0; b < rows.length; b += NB_WRITE_BATCH_ROWS_) {
    var chunk = rows.slice(b, b + NB_WRITE_BATCH_ROWS_).map(function (r) {
      var padded = r.slice();
      while (padded.length < width) padded.push('');
      return padded;
    });
    sh.getRange(b + 1, 1, chunk.length, width).setValues(chunk);
  }
  var old = ss.getSheetByName(name);
  if (old) ss.deleteSheet(old);
  sh.setName(name);
}

/** Resize a tab to exactly rows x cols (allocated cells count against the cap). */
function nbSheetsSize_(sh, rows, cols) {
  var mr = sh.getMaxRows(), mc = sh.getMaxColumns();
  if (mr < rows) sh.insertRowsAfter(mr, rows - mr);
  else if (mr > rows) sh.deleteRows(rows + 1, mr - rows);
  if (mc < cols) sh.insertColumnsAfter(mc, cols - mc);
  else if (mc > cols) sh.deleteColumns(cols + 1, mc - cols);
}

/** Reads tab `name` back into the newline-joined JSON lines it was written from. */
function nbSheetsReadTab_(ss, name) {
  var sh = ss.getSheetByName(name);
  if (!sh) return '';
  var lr = sh.getLastRow(), lc = sh.getLastColumn();
  if (lr < 1 || lc < 1) return '';
  return sh.getRange(1, 1, lr, lc).getValues()
    .map(function (r) { return r.map(function (v) { return v == null ? '' : String(v); }).join(''); })
    .filter(function (l) { return l.length; })
    .join('\n');
}

// ── ESC-D8: scrub a deleted escalation out of the backups ─────────────
//
// Owner ruling 2026-10-02 (option C): a permanent delete must not survive in
// the backups. deleteEscalation calls nbScrubAfterDelete_ AFTER its Neon
// transaction commits and OUTSIDE the escalation write lock. The ids go on a
// queue (NEON_BACKUP_SCRUB_PENDING) FIRST, so a scrub that throws or is killed
// leaves them queued; then every `escalations-*.jsonl` snapshot and every
// `escalation_activity` month / part / tail file is rewritten without the
// rows of those ids, in EVERY store this install has written to (the Drive
// folder and the Sheets workbook -- a run that fell back to Sheets leaves the
// older Drive files behind). Ids leave the queue only once every store opened
// and every file is clean; the next backup run retries the rest, and the
// Health page's `backup-scrub` row shows what is still waiting.
//
// The ENG-1 trap: rewriting a file stamps it "last updated today", and that
// date is what marks a CLOSED month final. A closed month that is not final
// yet (still missing its last days) would be frozen short by a scrub run on or
// after its final date -- so such a file is DEFERRED, never rewritten; the
// next backup run finalizes the month from Neon (where the rows are already
// gone) before it retries the scrub. A write before the final date cannot
// mark it final, so those files are scrubbed at once.
//
// Limits (Operator State #28): Drive keeps prior revisions of a file for 30
// days and a spreadsheet keeps its version history -- the scrub rewrites the
// current content only.

var NB_SCRUB_PROP_ = 'NEON_BACKUP_SCRUB_PENDING';
var NB_SCRUB_MAX_IDS_ = 150;   // keeps the queue under the 9 KB property-value cap
var NB_SCRUB_SNAPSHOT_RE_ = /^escalations-\d{4}-\d{2}-\d{2}\.jsonl$/;
var NB_SCRUB_ACTIVITY_RE_ = /^escalation_activity-(\d{4}-\d{2})(?:\.part\d+|\.tail)?\.jsonl$/;

/** EDITOR-RUN (admin): retry the pending scrub now instead of at the next backup run. */
function runNeonBackupScrubNow() {
  assertAdmin_();
  var res = nbScrubPending_();
  Logger.log('runNeonBackupScrubNow: ' + JSON.stringify(res));
  return res;
}

/**
 * Called by deleteEscalation after the commit, with the lock released. Never
 * throws -- the delete already succeeded; a failed scrub stays queued.
 */
function nbScrubAfterDelete_(ids) {
  try {
    var clean = (ids || []).map(function (x) { return String(x || '').trim(); })
      .filter(function (x) { return x; });
    if (!clean.length) return { status: 'none', pending: nbScrubQueue_().ids.length };
    nbScrubUpdateQueue_(function (q) {
      clean.forEach(function (id) {
        if (q.ids.indexOf(id) !== -1) return;
        if (q.ids.length >= NB_SCRUB_MAX_IDS_) { q.dropped = (q.dropped || 0) + 1; return; }
        q.ids.push(id);
      });
      if (!q.since) q.since = new Date().toISOString();
      return q;
    });
    return nbScrubPending_();
  } catch (e) {
    var msg = (e && e.message) ? e.message : String(e);
    Logger.log('nbScrubAfterDelete_: ' + msg);
    return { status: 'queued', error: msg };
  }
}

/** The queue: { ids: [...], since, lastAttempt, lastError, dropped }. */
function nbScrubQueue_() {
  var raw = '';
  try { raw = PropertiesService.getScriptProperties().getProperty(NB_SCRUB_PROP_) || ''; } catch (e) { raw = ''; }
  var q = null;
  try { q = raw ? JSON.parse(raw) : null; } catch (e) { q = null; }
  if (!q || typeof q !== 'object') q = {};
  q.ids = Array.isArray(q.ids) ? q.ids.map(String) : [];
  return q;
}

/** Read-modify-write the queue under the script lock (an empty queue clears the property). */
function nbScrubUpdateQueue_(fn) {
  var lock = LockService.getScriptLock();
  var held = false;
  try { held = lock.tryLock(10000); } catch (e) { held = false; }
  try {
    var q = fn(nbScrubQueue_()) || { ids: [] };
    var props = PropertiesService.getScriptProperties();
    if (!q.ids.length && !q.dropped) props.deleteProperty(NB_SCRUB_PROP_);
    else props.setProperty(NB_SCRUB_PROP_, JSON.stringify(q));
    return q;
  } finally {
    if (held) { try { lock.releaseLock(); } catch (re) {} }
  }
}

// B2/ENG-12 (broad-scan 2026-10-12): the backup files have ONE writer at a
// time. Two scrubs (two deletes seconds apart) used to read the same file and
// write it back in either order -- the later write could restore the other's
// rows while its id had already left the queue -- and a scrub overlapping the
// Saturday run could overwrite the Sheets store's `_index`. The script lock
// is shared by every admin write, so it is not held across file I/O; instead a
// LEASE in the script cache (TTL-bounded, so a killed run can never wedge it)
// is claimed under a SHORT script lock. The backup run holds it for its whole
// run; a scrub that finds it held leaves its ids queued (the holder's scrub
// pass loops over late arrivals, and the next backup run retries the rest).
var NB_LEASE_KEY_ = 'nbBackupFilesLease';
var NB_LEASE_SCRUB_TTL_S_ = 300;    // a scrub rewrites a handful of files
var NB_LEASE_BACKUP_TTL_S_ = 600;   // NB_RUN_BUDGET_MS_ + its last file writes
var NB_SCRUB_MAX_PASSES_ = 3;       // late-arrival re-reads per scrub

/**
 * Claims the backup-files lease for `who` ('scrub' | 'backup'). Returns a token
 * or null (held by another run). `waitMs` > 0 polls for that long first; `force`
 * takes the lease anyway once the wait is over (the backup run: a weekly run
 * must not be skipped because a scrub stalled -- the TTL bounds the overlap).
 */
function nbLeaseClaim_(who, ttlS, waitMs, force) {
  var cache = CacheService.getScriptCache();
  var token = who + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);
  var deadline = Date.now() + (Number(waitMs) || 0);
  // Bounded by count as well as the clock (a frozen clock must not spin forever).
  for (var tries = Math.ceil((Number(waitMs) || 0) / 5000) + 1; tries > 0; tries--) {
    var last = tries === 1;
    var lock = LockService.getScriptLock();
    var held = false;
    try { held = lock.tryLock(10000); } catch (e) { held = false; }
    if (held) {
      try {
        var cur = cache.get(NB_LEASE_KEY_);
        if (!cur || (force && (last || Date.now() >= deadline))) {
          cache.put(NB_LEASE_KEY_, token, ttlS);
          return token;
        }
      } finally { try { lock.releaseLock(); } catch (re) {} }
    }
    if (last || Date.now() >= deadline) break;
    Utilities.sleep(5000);
  }
  return force ? token : null;   // force without the script lock: proceed, unleased
}

/** Releases the lease if `token` still holds it (a TTL-expired lease is left alone). */
function nbLeaseRelease_(token) {
  if (!token) return;
  var lock = LockService.getScriptLock();
  var held = false;
  try { held = lock.tryLock(10000); } catch (e) { held = false; }
  try {
    var cache = CacheService.getScriptCache();
    if (cache.get(NB_LEASE_KEY_) === token) cache.remove(NB_LEASE_KEY_);
  } catch (e) { /* best-effort -- the TTL frees it */ }
  finally { if (held) { try { lock.releaseLock(); } catch (re) {} } }
}

/**
 * Scrubs every queued id; dequeues them only when every store came back clean.
 * `leaseToken`: the caller already holds the backup-files lease (the backup
 * run's step 5); otherwise this claims it, and returns status 'busy' (ids stay
 * queued) when another run holds it.
 */
function nbScrubPending_(leaseToken) {
  var q0 = nbScrubQueue_();
  if (!q0.ids.length) return { status: 'none', pending: 0, dropped: q0.dropped || 0 };
  var own = leaseToken ? null : nbLeaseClaim_('scrub', NB_LEASE_SCRUB_TTL_S_, 0, false);
  if (!leaseToken && !own) {
    return { status: 'busy', pending: q0.ids.length, dropped: q0.dropped || 0,
             files: 0, lines: 0, deferred: [], errors: [] };
  }
  var total = { files: 0, lines: 0 };
  var out = null;
  try {
    // ENG-12: ids queued WHILE a pass runs are picked up by the next pass, so a
    // delete that found the lease held is not left waiting for the weekly run.
    for (var pass = 0; pass < NB_SCRUB_MAX_PASSES_; pass++) {
      var q = nbScrubQueue_();
      if (!q.ids.length) break;
      var ids = q.ids.slice();
      var res;
      try {
        res = nbScrubIds_(ids, Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'));
      } catch (e) {
        res = { ok: false, files: 0, lines: 0, deferred: [], errors: [(e && e.message) ? e.message : String(e)] };
      }
      total.files += res.files; total.lines += res.lines;
      var done = res.ok && !res.errors.length && !res.deferred.length;
      var after = nbScrubUpdateQueue_(function (cur) {
        if (done) cur.ids = cur.ids.filter(function (id) { return ids.indexOf(id) === -1; });
        cur.lastAttempt = new Date().toISOString();
        cur.lastError = done ? '' : (res.errors.concat(res.deferred.length
          ? ['deferred until the next backup run finalizes ' + res.deferred.join(', ')] : []).join('; ')).slice(0, 600);
        if (!cur.ids.length) cur.since = '';
        return cur;
      });
      out = { status: done && !after.ids.length ? 'ok' : 'pending', pending: after.ids.length,
              dropped: after.dropped || 0, files: total.files, lines: total.lines,
              deferred: res.deferred, errors: res.errors };
      if (!done) break;
    }
  } finally {
    if (own) nbLeaseRelease_(own);
  }
  return out || { status: 'none', pending: 0, dropped: q0.dropped || 0 };
}

/**
 * The stores this install has written to (never creates one). Each carries
 * `active`: whether runNeonBackup_ writes to it now (nbStore_'s rule --
 * NEON_BACKUP_STORE=sheets, else the Drive folder once one is set, else the
 * workbook). B2/ENG-11: only the ACTIVE store's closed months get finalized by
 * a later backup run, so only there may a scrub DEFER a file.
 */
function nbScrubStores_() {
  var props = PropertiesService.getScriptProperties();
  var out = { stores: [], errors: [] };
  var fid = props.getProperty('NEON_BACKUP_FOLDER_ID');
  var forcedSheets = String(props.getProperty('NEON_BACKUP_STORE') || '').trim().toLowerCase() === 'sheets';
  var activeLabel = (forcedSheets || !fid) ? 'sheets' : 'drive';
  if (fid) {
    try {
      var df = DriveApp.getFolderById(fid);
      // B2/ENG-10: a trashed folder still opens; its files are not "clean".
      if (df && typeof df.isTrashed === 'function' && df.isTrashed()) throw new Error('the folder is in the Drive trash');
      out.stores.push({ label: 'drive', folder: df, active: activeLabel === 'drive' });
    } catch (e) {
      out.errors.push('Drive folder ' + fid + ': ' + ((e && e.message) ? e.message : e)
        + (activeLabel === 'drive' ? '' : ' (no longer the backup store -- clear NEON_BACKUP_FOLDER_ID if it is retired)'));
    }
  }
  var sid = props.getProperty('NEON_BACKUP_SS_ID');
  if (sid) {
    try {
      out.stores.push({ label: 'sheets', folder: nbSheetsChainFor_(SpreadsheetApp.openById(sid), nbSheetsArchiveIds_(props, sid), props),   // RO-1
                        active: activeLabel === 'sheets' });
    } catch (e2) {
      out.errors.push('backup workbook ' + sid + ': ' + ((e2 && e2.message) ? e2.message : e2)
        + (activeLabel === 'sheets' ? '' : ' (no longer the backup store -- clear NEON_BACKUP_SS_ID if it is retired)'));
    }
  }
  return out;
}

/**
 * Rewrites every escalation backup file without the rows of `ids`.
 * Returns { ok, files (rewritten), lines (removed), deferred: [names], errors }.
 */
function nbScrubIds_(ids, todayIso) {
  var set = {};
  ids.forEach(function (id) { set[id] = true; });
  var st = nbScrubStores_();
  var res = { ok: true, files: 0, lines: 0, deferred: [], errors: st.errors.slice() };
  var currentYm = String(todayIso).slice(0, 7);
  st.stores.forEach(function (s) {
    try {
      var names = [];
      var it = s.folder.getFiles();
      while (it.hasNext()) names.push(it.next().getName());
      names.sort().forEach(function (name) {
        var snap = NB_SCRUB_SNAPSHOT_RE_.test(name);
        var act = NB_SCRUB_ACTIVITY_RE_.exec(name);
        if (!snap && !act) return;
        var file = nbFirstFile_(s.folder, name);
        if (!file) return;
        var body = String(file.getBlob().getDataAsString() || '');
        if (!ids.some(function (id) { return body.indexOf(id) !== -1; })) return;   // cheap pre-check
        var key = snap ? 'id' : 'escalation_id';
        var removed = 0, unparsed = 0;
        var kept = body.split('\n').filter(function (l) {
          if (!l.trim()) return false;
          var row = null;
          try { row = JSON.parse(l); } catch (e) { row = null; }
          if (!row) {
            if (ids.some(function (id) { return l.indexOf(id) !== -1; })) unparsed++;
            return true;
          }
          if (set[String(row[key])]) { removed++; return false; }
          return true;
        });
        if (unparsed) res.errors.push(s.label + ' ' + name + ': ' + unparsed + ' unparseable line(s) name a deleted id');
        if (!removed) return;
        // B2/ENG-11: defer only in the ACTIVE store. A store the backup no
        // longer writes never finalizes its closed months, so a deferral there
        // was permanent -- and one deferred file held EVERY queued id (the
        // queue drains all-or-nothing) until the cap started dropping new
        // deletes. An inactive store is scrubbed at once; its finality stamp
        // no longer steers any backup run.
        if (act && s.active !== false && !nbScrubMonthSafe_(s.folder, act[1], currentYm, todayIso)) {
          res.deferred.push(s.label + ' ' + name);
          return;
        }
        file.setContent(kept.join('\n'));
        res.files++;
        res.lines += removed;
      });
      // SIG-2: then the copies no name resolves to (superseded(), above). The
      // loop reads each name's LIVE copy only, so an archived tab Sheets had
      // refused to delete was reported once, by the pass that shadowed it;
      // the next pass found the live copy clean, let the ids leave the queue
      // and Health read clean, with the text still in the archive. Such a tab
      // is deleted here whatever it holds (it is unreachable garbage the store
      // already tried to delete); one that still cannot be deleted and names a
      // queued id keeps that id queued, on every run.
      var held = [];
      if (typeof s.folder.superseded === 'function') {
        s.folder.superseded(function (n) { return NB_SCRUB_SNAPSHOT_RE_.test(n) || NB_SCRUB_ACTIVITY_RE_.test(n); })
          .forEach(function (x) {
            var why = '';
            try { x.drop(); return; } catch (de) { why = (de && de.message) ? de.message : String(de); }
            var text = null;
            try { text = String(x.read() || ''); } catch (re) { text = null; }   // unreadable: not known clean
            if (text !== null && !ids.some(function (id) { return text.indexOf(id) !== -1; })) return;
            held.push(x.tab + ' in workbook ' + x.workbook + ' (' + String(why).slice(0, 80) + ')');
          });
      }
      if (held.length) {
        res.errors.push(s.label + ': deleted rows remain in an archived workbook (Sheets refused to delete its tab): '
          + held.join(', '));
      }
    } catch (e) {
      res.errors.push(s.label + ': ' + ((e && e.message) ? e.message : e));
    }
  });
  if (res.errors.length) res.ok = false;
  return res;
}

/**
 * ENG-1 guard: may a scrub rewrite a file of month `ym` today? Yes for the
 * current month, for a closed month already FINAL (its main file or tail was
 * written on/after the final date), and before the final date (a write then
 * cannot mark it final). No otherwise -- the backup run must finalize it first.
 */
function nbScrubMonthSafe_(folder, ym, currentYm, todayIso) {
  if (ym >= currentYm) return true;
  var finalOn = nbAddDaysIso_(nbNextMonth_(ym) + '-01', NB_FINAL_GRACE_DAYS_);
  if (todayIso < finalOn) return true;
  var main = nbMonthMainFile_(folder, 'escalation_activity', ym);
  var tail = nbFirstFile_(folder, 'escalation_activity-' + ym + '.tail.jsonl');
  var mu = main ? nbFileUpdatedIso_(main) : '';
  var tu = tail ? nbFileUpdatedIso_(tail) : '';
  return !!((mu && mu >= finalOn) || (tu && tu >= finalOn));
}

// ── Restore (either store) ────────────────────────────────────────────

var NB_RESTORE_TABLES_ = ['escalations', 'escalation_activity', 'inbound_calls', 'outbound_calls', 'direct_calls',
                          'dept_config', 'alert_config', 'digest_config'];
var NB_RESTORE_BATCH_ = 500;

/**
 * EDITOR-RUN (admin). Loads one backed-up file back into its Neon table,
 * INSERT ... ON CONFLICT DO NOTHING, so rows still present are left alone and
 * only missing ones come back. Set the Script Property NEON_RESTORE_FILE to a
 * file name ('inbound_calls-2026-09.jsonl') or a month base ('inbound_calls-2026-09',
 * which takes the month file or its .partN files, plus any .tail file).
 * PREVIEW by default -- it reports what it would insert. Set
 * NEON_RESTORE_APPLY=true to write; both properties are cleared after an
 * applied run. Reads whichever store the backup uses (nbStore_).
 */
function restoreNeonBackupFile() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var want = String(props.getProperty('NEON_RESTORE_FILE') || '').trim();
  var apply = String(props.getProperty('NEON_RESTORE_APPLY') || '').trim().toLowerCase() === 'true';
  if (!want) {
    Logger.log('restoreNeonBackupFile: set NEON_RESTORE_FILE first (e.g. inbound_calls-2026-09).');
    return { ok: false, reason: 'NEON_RESTORE_FILE unset' };
  }
  var table = nbRestoreTableFor_(want);
  if (!table) {
    Logger.log('restoreNeonBackupFile: "' + want + '" does not name a backed-up table ('
      + NB_RESTORE_TABLES_.join(', ') + ').');
    return { ok: false, reason: 'unknown table' };
  }
  var folder = nbStore_({ noCreate: true }).folder;   // F15: a restore never creates (or repoints) a store
  var files = nbRestoreFileList_(folder, want);
  if (!files.length) {
    Logger.log('restoreNeonBackupFile: no backup file matches "' + want + '".');
    return { ok: false, reason: 'no file' };
  }
  var lines = [];
  files.forEach(function (f) {
    String(f.getBlob().getDataAsString() || '').split('\n').forEach(function (l) {
      if (l.trim()) lines.push(l.trim());
    });
  });
  var bad = 0;
  lines.forEach(function (l) { try { JSON.parse(l); } catch (e) { bad++; } });
  // ESC-D8: never restore an escalation that was deleted but is still waiting
  // to be scrubbed out of the backups.
  var skippedDeleted = 0;
  if (!bad && (table === 'escalations' || table === 'escalation_activity')) {
    var gone = {};
    nbScrubQueue_().ids.forEach(function (id) { gone[id] = true; });
    var idKey = table === 'escalations' ? 'id' : 'escalation_id';
    lines = lines.filter(function (l) {
      if (gone[String(JSON.parse(l)[idKey])]) { skippedDeleted++; return false; }
      return true;
    });
  }
  var summary = { ok: true, table: table, files: files.map(function (f) { return f.getName(); }),
                  rows: lines.length, unparseable: bad, applied: apply, inserted: 0,
                  skippedDeleted: skippedDeleted };
  if (bad) {
    summary.ok = false;
    Logger.log('restoreNeonBackupFile: ' + bad + ' line(s) are not valid JSON -- refusing to restore.');
    return summary;
  }
  if (!apply) {
    Logger.log('restoreNeonBackupFile PREVIEW: ' + lines.length + ' row(s) from ' + summary.files.join(', ')
      + ' -> ' + table + '. Rows already in Neon are skipped (ON CONFLICT DO NOTHING). '
      + (skippedDeleted ? skippedDeleted + ' row(s) of deleted escalations are left out (ESC-D8). ' : '')
      + 'Set NEON_RESTORE_APPLY=true and run again to write.');
    return summary;
  }
  var conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) throw new Error('restoreNeonBackupFile: Neon unreachable/unconfigured.');
  try {
    var sql = 'INSERT INTO ' + table + ' SELECT * FROM json_populate_recordset(NULL::' + table
      + ', ?::json) ON CONFLICT DO NOTHING';
    for (var b = 0; b < lines.length; b += NB_RESTORE_BATCH_) {
      var st = conn.prepareStatement(sql);
      st.setString(1, '[' + lines.slice(b, b + NB_RESTORE_BATCH_).join(',') + ']');
      summary.inserted += st.executeUpdate() || 0;
      st.close();
    }
  } finally {
    try { conn.close(); } catch (ce) {}
  }
  props.deleteProperty('NEON_RESTORE_FILE');
  props.deleteProperty('NEON_RESTORE_APPLY');
  Logger.log('restoreNeonBackupFile: inserted ' + summary.inserted + ' of ' + lines.length
    + ' row(s) into ' + table + ' (the rest were already present).');
  return summary;
}

/** PURE: the table a backup file name belongs to (allowlisted), or null. */
function nbRestoreTableFor_(name) {
  var n = String(name || '');
  var best = null;
  NB_RESTORE_TABLES_.forEach(function (t) {
    if (n.indexOf(t + '-') === 0 && (!best || t.length > best.length)) best = t;
  });
  return best;
}

/** The file(s) a restore request names: exact, else the month base's file/parts + tail. */
function nbRestoreFileList_(folder, want) {
  var exact = nbFirstFile_(folder, want);
  if (exact) return [exact];
  var base = want.replace(/\.jsonl$/, '');
  var out = [];
  var main = nbFirstFile_(folder, base + '.jsonl');
  if (main) out.push(main);
  else {
    for (var p = 1; ; p++) {
      var part = nbFirstFile_(folder, base + '.part' + p + '.jsonl');
      if (!part) break;
      out.push(part);
    }
  }
  var tail = nbFirstFile_(folder, base + '.tail.jsonl');
  if (tail) out.push(tail);
  return out;
}

/**
 * The backup folder -- from NEON_BACKUP_FOLDER_ID, auto-created ONCE (only when
 * no id is set).
 *
 * B2/ENG-10 (broad-scan 2026-10-12): the BU-1 rule, applied to Drive. Any
 * getFolderById error -- a transient Drive failure, or a restore run by an
 * admin who cannot open the owner's folder -- used to create a fresh EMPTY
 * folder and repoint the property: the history was orphaned (restore and the
 * ESC-D8 scrub stopped looking at it, so deleted escalations stayed there),
 * closed months were re-fetched without their already-pruned journeys, and the
 * run still recorded `ok`, so retention kept pruning. A set id that cannot be
 * opened, or a folder in the trash (getFolderById returns a trashed folder,
 * and Drive purges the trash after 30 days), now THROWS an error marked
 * `nbConfigured`, which nbStore_ refuses to paper over with the Sheets store:
 * the run records FAILED, so Health shows it and the retention gate holds.
 */
function nbFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('NEON_BACKUP_FOLDER_ID');
  if (id) {
    var folder = null, why = '';
    try { folder = DriveApp.getFolderById(id); }
    catch (e) { why = (e && e.message) ? e.message : String(e); }
    if (folder && typeof folder.isTrashed === 'function' && folder.isTrashed()) {
      folder = null;
      why = 'the folder is in the Drive trash';
    }
    if (folder) return folder;
    var err = new Error('the backup folder NEON_BACKUP_FOLDER_ID=' + id + ' could not be used (' + why
      + '). NOT recreating it -- a new folder would orphan the backup history. Restore it from the trash, '
      + 'run the backup as its owner, or retry later; to switch stores on purpose, set NEON_BACKUP_STORE=sheets '
      + '(or clear NEON_BACKUP_FOLDER_ID if the folder was deleted deliberately).');
    err.nbConfigured = true;
    throw err;
  }
  var created = DriveApp.createFolder(NEON_BACKUP_FOLDER_NAME);
  props.setProperty('NEON_BACKUP_FOLDER_ID', created.getId());
  return created;
}

function nbKeep_() {
  var n = parseInt(PropertiesService.getScriptProperties().getProperty('NEON_BACKUP_KEEP'), 10);
  return (isFinite(n) && n > 0) ? n : NEON_BACKUP_KEEP_DEFAULT;
}

function nbHour_() {
  var n = parseInt(PropertiesService.getScriptProperties().getProperty('NEON_BACKUP_HOUR'), 10);
  return (isFinite(n) && n >= 0 && n <= 23) ? n : NEON_BACKUP_HOUR_DEFAULT;
}

function nbRecord_(outcome) {
  try {
    var props = PropertiesService.getScriptProperties();
    props.setProperty('NEON_BACKUP_LAST', new Date().toISOString());
    props.setProperty('NEON_BACKUP_LAST_RESULT', String(outcome).slice(0, 2000));
  } catch (e) { /* best-effort */ }
}

function uninstallNeonBackupTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runNeonBackup_') ScriptApp.deleteTrigger(triggers[i]);
  }
}

function getNeonBackupStatus_() {
  var props = PropertiesService.getScriptProperties();
  var installed = false;
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runNeonBackup_') { installed = true; break; }
  }
  var sheetsId = props.getProperty('NEON_BACKUP_SS_ID') || null;
  var lastResult0 = props.getProperty('NEON_BACKUP_LAST_RESULT') || '';
  return {
    installed:  installed,
    hour:       nbHour_(),
    keep:       nbKeep_(),
    folderId:   props.getProperty('NEON_BACKUP_FOLDER_ID') || null,
    // Sheets fallback: where the last run actually wrote, and the workbook link.
    store:      /\| store sheets/.test(lastResult0) ? 'sheets' : (/\| store drive/.test(lastResult0) ? 'drive' : null),
    sheetsUrl:  sheetsId ? ('https://docs.google.com/spreadsheets/d/' + sheetsId) : null,
    lastRun:    props.getProperty('NEON_BACKUP_LAST') || null,
    lastResult: props.getProperty('NEON_BACKUP_LAST_RESULT') || null,
  };
}
