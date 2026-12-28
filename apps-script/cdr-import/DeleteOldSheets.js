/**
 * Call_Legs_* retention prune. Deletes per-day leg sheets older than
 * RETENTION_CUTOFF_DAYS (14). This window is LOAD-BEARING far beyond disk
 * hygiene: the inbound/outbound journey backfills, the per-queue split
 * backfill (Operator State #40), and the deferred mirror's pruned-sheet
 * detection all assume it runs -- see Operator State #43.
 *
 * C-3: this used to have NO in-repo installer, menu item, caller, or
 * telemetry -- it survived only as a hand-made trigger invisible to the
 * repo. It now has:
 *   - installRetentionPruneTrigger / uninstallRetentionPruneTrigger
 *     (editor-run or CDR Tools menu; daily, early morning);
 *   - runRetentionPrune_ (the trigger handler): logs a `retentionPrune`
 *     Pipeline Health row per run (success + deleted count, or failure),
 *     so the Health page's "Recent pipeline step failures" and the
 *     PipelineWatch push both see a broken prune -- and the row's very
 *     existence is the proof-of-life the checklist item asks about.
 *
 * deleteOldCDRSheets() stays hand-runnable and keeps its name (any
 * pre-existing hand-made trigger on it keeps working); it now returns
 * the counts instead of only logging.
 */

var RETENTION_SHEET_PREFIX = 'Call_Legs_';
var RETENTION_CUTOFF_DAYS = 14;

// ING-5 (broad-scan 2026-09-23, Batch 8): the documented RECOVERY for a date
// past the window is to recreate its Call_Legs_<date> tab from the provider CSV
// and re-run the build / backfill -- but the nightly prune deleted that tab
// again before anyone got to it, since by definition it is older than the
// cutoff. A recovered tab is now HELD: the RETENTION_HOLD Script Property maps
// tab name -> hold-until (ms), the prune skips a held tab and drops expired
// holds. importBulkCSVsFromDrive holds every tab it creates; a tab recreated
// by hand is held by running holdCallLegsForRecovery() from the editor.
var RETENTION_HOLD_PROP = 'RETENTION_HOLD';
var RETENTION_RECOVERY_HOLD_DAYS = 3;

function retentionHoldRead_() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(RETENTION_HOLD_PROP);
    var m = raw ? JSON.parse(raw) : {};
    return (m && typeof m === 'object') ? m : {};
  } catch (e) { return {}; }
}
function retentionHoldWrite_(map) {
  try {
    var props = PropertiesService.getScriptProperties();
    if (Object.keys(map).length) props.setProperty(RETENTION_HOLD_PROP, JSON.stringify(map));
    else props.deleteProperty(RETENTION_HOLD_PROP);
  } catch (e) { Logger.log('retentionHoldWrite_: ' + e); }
}
/** Holds the named Call_Legs tabs from the prune for `days` (default 3). */
function retentionHoldTabs_(names, days) {
  var map = retentionHoldRead_();
  var until = Date.now() + (days || RETENTION_RECOVERY_HOLD_DAYS) * 86400000;
  (names || []).forEach(function (n) { if (n) map[n] = Math.max(Number(map[n]) || 0, until); });
  retentionHoldWrite_(map);
  return until;
}
/**
 * Editor-run (ING-5): after recreating Call_Legs_* tabs BY HAND for a
 * recovery, run this so the next prune does not delete them before the
 * rebuild / backfill runs. Holds every Call_Legs tab currently older than
 * the cutoff for RETENTION_RECOVERY_HOLD_DAYS.
 */
function holdCallLegsForRecovery() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('holdCallLegsForRecovery: run from the bound CDR Import project.');
  var now = new Date();
  var todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  var names = ss.getSheets().map(function (sh) { return sh.getName(); }).filter(function (n) {
    var m = n.match(/^Call_Legs_(\d{4})-(\d{2})-(\d{2})$/);
    return !!m && (todayUtc - Date.UTC(+m[1], +m[2] - 1, +m[3])) / 86400000 > RETENTION_CUTOFF_DAYS;
  });
  var until = retentionHoldTabs_(names, RETENTION_RECOVERY_HOLD_DAYS);
  Logger.log('holdCallLegsForRecovery: held ' + names.length + ' tab(s) until ' + new Date(until)
    + (names.length ? ': ' + names.join(', ') : ''));
  return { held: names.length, until: new Date(until).toISOString(), tabs: names };
}

// PIPE-2 (broad-scan 2026-10-01): the prune was AGE-ONLY, so a tab that was
// never imported -- the pending loop stalled on a bad tab (PIPE-1), a
// future-dated tab hid the real ones, a partial bulk recovery lost its hold --
// was deleted at 15 days with the day's data never landing anywhere. An
// over-age tab is now deleted only when the date is PROVEN imported: its name
// is in the `lastSheets` memo, or its date is in DQE or QCD Historical Data
// (the memo is capped at 60 names, so history is the authoritative check, read
// once and only when some over-age tab is not in the memo). A tab that cannot
// be proven imported is KEPT and named in the prune's Pipeline Health row; if
// the history read itself fails, every unproven tab is kept and the row is a
// FAILURE (retention is then not being enforced).
/** Union of the ISO dates present in DQE (col B) and QCD (col C) Historical Data. */
function retentionHistoryIsos_() {
  var target = SpreadsheetApp.openById(getTargetSsId_());
  var dqe = buildHistoryDateSet(target, 'DQE Historical Data', 2);
  var qcd = buildHistoryDateSet(target, 'QCD Historical Data', 3);
  return { has: function (iso) { return dqe.has(iso) || qcd.has(iso); },
           dqeHas: function (iso) { return dqe.has(iso); } };   // OFB-4
}

// OFB-4 (broad-scan 2026-11-09, Batch 7): "imported" and "nothing queued" are
// still narrower than what is BUILT from a Call_Legs tab. Three things could
// fail inside an import that otherwise succeeded -- so the tab was remembered
// in `lastSheets`, nothing was queued, and the prune deleted the only source
// they can be rebuilt from:
//   - the DQE build threw while QCD wrote (the proof above is DQE *or* QCD,
//     and the memo proves neither);
//   - the Direct Call History build failed;
//   - the per-call capture (inbound_calls / outbound_calls) failed on a
//     Neon-unreachable day in the default inline mode, which queues nothing.
// So a tab that has passed every check above is examined once more, right
// before the delete, and KEPT (and named) while any of the three is owed.
// Direct and the per-call capture are not merely checked: the catch-up the
// pending-import loop already uses for a half-finished date is run for it
// (it writes what is missing and is a no-op for a date that is whole), so the
// normal case is a tab that goes on to be deleted with nothing lost.
var RETENTION_DERIVED_BUDGET_MS_ = 150000;   // no new last-chance check starts past this much of the run; the rest wait a night
var RETENTION_PH_SCAN_ROWS_ = 6000;          // newest Pipeline Health rows searched for a date's DQE outcome

/**
 * OFB-4: the newest DQE build outcome Pipeline Health holds for `iso` --
 * 'success' (a rows:0 success is a day with nothing to build), 'failure', or
 * '' when none is on record. `memo` carries the one sheet read across tabs.
 */
function retentionDqeOutcome_(iso, memo) {
  if (!memo.grid) {
    var sh = SpreadsheetApp.openById(getTargetSsId_()).getSheetByName('Pipeline Health');
    var last = sh ? sh.getLastRow() : 0;
    var start = Math.max(2, last - RETENTION_PH_SCAN_ROWS_ + 1);
    // Step, Status, Rows, Duration, Notes (the dashboard's PIPELINE_HEALTH_HEADERS order).
    memo.grid = (last >= 2) ? sh.getRange(start, 2, last - start + 1, 5).getValues() : [];
  }
  var p = String(iso).split('-');
  var tag = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0).toDateString();   // the writers' own note prefix
  for (var i = memo.grid.length - 1; i >= 0; i--) {
    if (!/^(processIntegratedHistory|bulkBackfill):DQE(-guard)?$/.test(String(memo.grid[i][0]))) continue;
    if (String(memo.grid[i][4]).indexOf(tag) !== 0) continue;
    return String(memo.grid[i][1]).toLowerCase() === 'failure' ? 'failure' : 'success';
  }
  return '';
}

/**
 * OFB-4: what is still owed from Call_Legs_<iso> beyond the history sheets --
 * a list of short reasons, [] when the tab can go. `historyIsos` is
 * retentionHistoryIsos_()'s result; `memo` is per-run scratch.
 */
function retentionDerivedOwed_(iso, historyIsos, memo) {
  var owed = [];
  var p = String(iso).split('-');
  var dateObj = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0);
  // 1. DQE. Absent from DQE history is fine only when the build is on record
  //    as having run clean for that date (a day with nothing to build).
  if (!historyIsos.dqeHas(iso)) {
    var outcome = retentionDqeOutcome_(iso, memo);
    if (outcome === 'failure') owed.push('DQE build failed');
    else if (outcome !== 'success') owed.push('no DQE rows and no DQE build on record');
  }
  // Neon is probed ONCE per run (before Direct, which reads Neon too since
  // PCC-1): while it is down every over-age tab is simply kept, without a
  // failed backfill (and its failure row) per tab per night for the length of
  // the outage. Skipped when Neon is not configured -- nothing to capture to.
  if (memo.neonConfigured === undefined) {
    memo.neonConfigured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST');
  }
  if (memo.neonConfigured && memo.neonUp === undefined) {
    memo.neonUp = true;
    if (typeof getReachableNeonConn_ === 'function') {
      var probe = null;
      try { probe = getReachableNeonConn_(); } catch (e) { probe = null; }
      memo.neonUp = !!probe;
      if (probe) { try { probe.close(); } catch (e) { /* closed */ } }
    }
  }
  // 2. Direct: the sheet rebuilt from the tab when it lacks the date (F7's
  //    catch-up), and -- PCC-1 -- the Neon copy too, `direct_calls` above all,
  //    whose only source is this tab.
  if (typeof pendingImportDirectCatchUp_ === 'function') {
    if (!memo.targetSS) memo.targetSS = SpreadsheetApp.openById(getTargetSsId_());
    if (!pendingImportDirectCatchUp_(memo.targetSS, iso, dateObj, { neonDown: memo.neonConfigured && !memo.neonUp })) {
      owed.push('Direct not whole (Direct Call History or its Neon copy)');
    }
  }
  // 3. Per-call capture: written when Neon lacks the date (PIPE-7's catch-up).
  if (typeof pendingImportPerCallCatchUp_ === 'function') {
    if (memo.neonConfigured && !memo.neonUp) {
      owed.push('per-call capture not confirmed (Neon unreachable)');
    } else if (memo.neonConfigured && !pendingImportPerCallCatchUp_(iso)) {
      owed.push('per-call capture not written (a write failed)');
    }
  }
  return owed;
}

// F9 (broad-scan 2026-10-14): "imported" is not "done". A date in DQE/QCD
// history can still OWE its per-call capture -- queued in the Neon Mirror Queue
// (deferred mode, a Neon outage outlasting the window) or held in the PIPE-7 /
// F7 catch-up ledger (PENDING_IMPORT_FAILURES) -- and both re-derive from the
// Call_Legs tab. Deleting it on day 15 lost inbound_calls / outbound_calls for
// good, and the drain only said so afterwards (SOURCE PRUNED, P-2). Such a tab
// is now KEPT and named until the debt clears.
/** The ISO dates whose Call_Legs tab is still owed a capture: { iso: true }. Throws on a failed read. */
function retentionOwedIsos_() {
  var owed = {};
  var ledgerProp = (typeof PENDING_IMPORT_FAILS_PROP_ !== 'undefined') ? PENDING_IMPORT_FAILS_PROP_ : 'PENDING_IMPORT_FAILURES';
  var raw = PropertiesService.getScriptProperties().getProperty(ledgerProp);
  if (raw) {
    var ledger = JSON.parse(raw);
    if (ledger && typeof ledger === 'object') Object.keys(ledger).forEach(function (iso) { owed[iso] = true; });
  }
  if (typeof getTargetSsId_ === 'function') {
    var queueName = (typeof NEON_MIRROR_QUEUE_SHEET !== 'undefined') ? NEON_MIRROR_QUEUE_SHEET : 'Neon Mirror Queue';
    var sh = SpreadsheetApp.openById(getTargetSsId_()).getSheetByName(queueName);
    if (sh && sh.getLastRow() >= 2) {
      var tz = Session.getScriptTimeZone();
      sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues().forEach(function (r) {
        var v = r[0];
        var iso = (v instanceof Date) ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : String(v || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) owed[iso] = true;
      });
    }
  }
  // BRS-2 (broad-scan 2026-12-18): a date still queued (or failed) in the bulk
  // run's Neon copy reads this tab for its inbound / outbound rows and its
  // per-call Direct list. Only the manual "Remove Split Tabs" knew that; the
  // nightly prune did not, and deleted the source of a copy still owed.
  Object.keys(retentionBulkNeonPending_()).forEach(function (iso) { owed[iso] = true; });
  return owed;
}

/** BRS-2: the bulk Neon queue's dates ({} when that file is not loaded). Throws on an unreadable queue. */
function retentionBulkNeonPending_() {
  return (typeof bulkNeonPendingDatesStrict_ === 'function') ? bulkNeonPendingDatesStrict_() : {};
}

function deleteOldCDRSheets() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    // P18: the old fallback opened getTargetSsId_() -- the CDR REPORT
    // workbook -- but the per-day Call_Legs_* sheets live in the IMPORT
    // (container-bound) workbook, like every other consumer reads them
    // (backfillInboundCalls, getLatestValidSheet, the previews). If that
    // fallback ever fired, the prune no-op'd against the wrong workbook
    // while runRetentionPrune_ logged a green "deleted 0, kept 0" success
    // row -- the load-bearing ~14-day retention silently stopped being
    // enforced. There is no property naming the source workbook, so the
    // honest move is to FAIL LOUDLY: runRetentionPrune_'s catch turns this
    // into a retentionPrune FAILURE Pipeline Health row.
    throw new Error('deleteOldCDRSheets: no active spreadsheet (unbound context?) — '
      + 'the Call_Legs_* sheets live in the CDR Import container workbook, and there '
      + 'is no configured pointer to it. Run from the bound project.');
  }
  var sheets = ss.getSheets();

  // Age is compared in WHOLE CALENDAR DAYS via Date.UTC, not by dividing a
  // local-midnight millisecond difference by 86_400_000. The old arithmetic
  // was DST-sensitive: a window containing the 25-hour fall-back day yielded
  // 14.0417 for a nominally-14-day-old tab, which cleared the `> 14` cutoff
  // and pruned it a day EARLY -- narrowing the load-bearing retention window
  // to 13 days for ~2 weeks each November, against a window the queue-split
  // backfill (Operator State #40) already races. Deletion is irreversible and
  // the per-leg queue identity exists nowhere else, so the safe direction is
  // to keep a tab a day too long, never to drop one a day too soon.
  // Date.UTC on the LOCAL y/m/d of each side removes the offset entirely, so
  // the difference is always an exact integer count of calendar days.
  var now = new Date();
  var todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());

  var deleted = 0, kept = 0, held = 0;
  var unimported = [], historyError = null;   // PIPE-2
  var owedTabs = [], owedIsos = null;         // F9
  var derivedTabs = [], unchecked = [];       // OFB-4
  var derivedMemo = {}, derivedLock = null, derivedLockTried = false;
  var pruneT0 = Date.now();
  var lastSheets = {};
  try {
    JSON.parse(PropertiesService.getScriptProperties().getProperty('lastSheets') || '[]')
      .forEach(function (n) { lastSheets[String(n)] = true; });
  } catch (e) { /* an unreadable memo just means every date is checked against history */ }
  var historyIsos = null;
  var provenImported = function (name, iso) {
    if (lastSheets[name]) return true;
    if (historyIsos === null && historyError === null) {
      try { historyIsos = retentionHistoryIsos_(); }
      catch (e) { historyError = (e && e.message) ? e.message : String(e); }
    }
    return historyError === null && historyIsos.has(iso);
  };
  // F9: read once, and only when a tab is about to be deleted. A failed read
  // keeps the tab (the PIPE-2 posture: no proof, no delete) and fails the row.
  var stillOwed = function (iso) {
    if (owedIsos === null && historyError === null) {
      try { owedIsos = retentionOwedIsos_(); }
      catch (e) { historyError = 'owed-capture check: ' + ((e && e.message) ? e.message : String(e)); }
    }
    return historyError !== null || !!owedIsos[iso];
  };
  // OFB-4: the last-chance check. Returns null when the tab can be deleted,
  // else why it is kept. The catch-ups WRITE (Direct, Neon), so they run under
  // the script lock every import takes; a busy lock or the time budget just
  // leaves the tab for the next night -- kept, never guessed.
  var derivedHold = function (iso) {
    if (historyIsos === null && historyError === null) {
      try { historyIsos = retentionHistoryIsos_(); }
      catch (e) { historyError = (e && e.message) ? e.message : String(e); }
    }
    if (historyError !== null) return 'history check failed';
    if (!derivedLockTried) {
      derivedLockTried = true;
      try {
        var lk = LockService.getScriptLock();
        if (lk.tryLock(5000)) derivedLock = lk;
      } catch (e) { derivedLock = null; }
    }
    if (!derivedLock) return 'not checked: an import is running';
    if (Date.now() - pruneT0 > RETENTION_DERIVED_BUDGET_MS_) return 'not checked this run';
    try {
      var why = retentionDerivedOwed_(iso, historyIsos, derivedMemo);
      return why.length ? why.join('; ') : null;
    } catch (e) {
      return 'check failed: ' + ((e && e.message) ? e.message : String(e));
    }
  };
  // FO-261-14 (owner 2026-12-02, SPL-1's option a): a tab the multi-day split
  // wrote is for a past date, and the PRUNE never backfills its per-call data.
  // Once its hold ends it is judged by the split's own rule -- gone when the
  // build ledger shows a DQE rebuild after the split, kept (with no catch-up)
  // until then -- and never by the F9 / OFB-4 checks below, whose catch-up
  // would write that date's per-call capture from here. The bulk run's own
  // Neon copy DOES write it since BM-1 (2026-12-08); whether split dates should
  // be left out of that copy is an open owner decision (FO-262-58).
  var splitRec = (typeof splitCreatedRead_ === 'function') ? splitCreatedRead_() : {};
  var splitRemoved = [], splitWaiting = [], splitLedger;   // splitLedger: undefined = not read yet
  // BRS-2: a split tab still queued for the bulk run's Neon copy is kept, as
  // "Remove Split Tabs" keeps it (BM-1). Read once; a failed read keeps the
  // tab and fails the row (no proof, no delete).
  var bulkPendingIsos = null, bulkPendingErr = false;
  /** null = not waiting on the bulk copy; else why the tab is kept. */
  var bulkPending = function (iso) {
    if (bulkPendingIsos === null && !bulkPendingErr) {
      try { bulkPendingIsos = retentionBulkNeonPending_(); }
      catch (e) {
        bulkPendingErr = true;
        if (historyError === null) historyError = 'bulk Neon queue check: ' + ((e && e.message) ? e.message : String(e));
      }
    }
    if (bulkPendingErr) return 'the bulk run\'s Neon queue could not be read';
    return (bulkPendingIsos && bulkPendingIsos[iso]) ? 'waiting for the bulk run\'s Neon copy (it reads this tab)' : null;
  };
  var splitVerdict = function (name) {
    if (splitLedger === undefined) {
      splitLedger = null;
      try {
        var lsh = SpreadsheetApp.openById(getTargetSsId_())
          .getSheetByName(typeof BUILD_LEDGER_SHEET_ !== 'undefined' ? BUILD_LEDGER_SHEET_ : 'Build Ledger');
        if (lsh) {
          var ll = lsh.getLastRow();
          splitLedger = ll > 1 ? lsh.getRange(2, 1, ll - 1, 3).getDisplayValues() : [];
        }
      } catch (e) { splitLedger = null; }
    }
    if (splitLedger === null) return 'no build ledger to prove a rebuild';
    var one = {}; one[name] = splitRec[name];
    return splitTabsRebuilt_(one, splitLedger).remove.length ? null : 'not rebuilt since the split';
  };
  // ING-5: recovery holds. Expired holds are dropped on the way.
  var holds = retentionHoldRead_(), holdsChanged = false, nowMs = Date.now();
  Object.keys(holds).forEach(function (n) {
    if (!(Number(holds[n]) > nowMs)) { delete holds[n]; holdsChanged = true; }
  });
  // Reverse loop so deletions don't shift the un-visited entries.
  for (var i = sheets.length - 1; i >= 0; i--) {
    var sheet = sheets[i];
    var name = sheet.getName();
    if (name.indexOf(RETENTION_SHEET_PREFIX) !== 0) continue;
    // TOOL-4 (broad-scan 2026-10-12): ANCHORED at both ends. The unanchored
    // pattern also matched a suffixed copy -- "Call_Legs_2026-09-01 (2)", the
    // name Sheets gives a duplicated recovery tab -- and aged it as that date,
    // so a hand-made recovery copy was deleted with the original. Only the
    // exact name the importer writes is pruned; anything else is kept (the
    // same "a name I do not understand is not acted on" posture as below).
    var dateMatch = name.match(/^Call_Legs_(\d{4})-(\d{2})-(\d{2})$/);
    if (!dateMatch) continue;
    // Reject out-of-range components instead of letting Date normalise them.
    // Date.UTC(2020, 12, 99) is a real timestamp (2021-04-09), so a nonsense
    // suffix used to be aged as whatever it rolled over to and could then be
    // deleted on that basis. For an irreversible delete the correct posture is
    // "this name is not one I understand, so I will not act on it": an
    // unparseable tab is skipped and therefore kept. The trade-off is that a
    // hand-made bad name accumulates rather than ageing out -- visible and
    // harmless, unlike deleting on a date nobody wrote.
    var sy = +dateMatch[1], sm = +dateMatch[2], sd = +dateMatch[3];
    if (sm < 1 || sm > 12 || sd < 1 || sd > 31) continue;
    var sheetUtc = Date.UTC(sy, sm - 1, sd);
    // Catches the day-vs-month combinations the range check above cannot
    // (Feb 30, Apr 31): if normalisation moved any component, the date the
    // name claims does not exist.
    var back = new Date(sheetUtc);
    if (back.getUTCFullYear() !== sy || back.getUTCMonth() !== sm - 1
        || back.getUTCDate() !== sd) continue;
    var dayDiff = (todayUtc - sheetUtc) / (1000 * 3600 * 24);
    if (dayDiff > RETENTION_CUTOFF_DAYS && holds[name]) {
      held++;   // ING-5: a recovery tab, kept until its hold expires
      Logger.log('Kept held recovery sheet: ' + name);
    } else if (dayDiff > RETENTION_CUTOFF_DAYS && splitRec[name] != null
               && typeof splitTabsRebuilt_ === 'function') {
      // FO-261-14: the split's rule, no per-call catch-up -- after BRS-2's check.
      var sWhy = bulkPending(dateMatch[1] + '-' + dateMatch[2] + '-' + dateMatch[3]) || splitVerdict(name);
      if (sWhy === null) {
        ss.deleteSheet(sheet);
        deleted++;
        splitRemoved.push(name);
        Logger.log('Deleted rebuilt split sheet: ' + name);
      } else {
        splitWaiting.push(name + ' (' + sWhy + ')');
        Logger.log('Kept split sheet (' + sWhy + '): ' + name);
      }
    } else if (dayDiff > RETENTION_CUTOFF_DAYS
               && !provenImported(name, dateMatch[1] + '-' + dateMatch[2] + '-' + dateMatch[3])) {
      unimported.push(name);   // PIPE-2: never imported (or unverifiable) -- kept
      Logger.log('Kept over-age sheet that is not proven imported: ' + name);
    } else if (dayDiff > RETENTION_CUTOFF_DAYS
               && stillOwed(dateMatch[1] + '-' + dateMatch[2] + '-' + dateMatch[3])) {
      owedTabs.push(name);     // F9: imported, but its per-call capture is still owed -- kept
      Logger.log('Kept over-age sheet whose capture is still owed: ' + name);
    } else if (dayDiff > RETENTION_CUTOFF_DAYS) {
      // OFB-4: everything above says the tab can go -- look once more at what
      // is built from it before the irreversible step.
      var hold = derivedHold(dateMatch[1] + '-' + dateMatch[2] + '-' + dateMatch[3]);
      if (hold === null) {
        ss.deleteSheet(sheet);
        deleted++;
        Logger.log('Deleted old sheet: ' + name);
      } else if (/^not checked/.test(hold)) {
        unchecked.push(name);
        Logger.log('Kept over-age sheet (' + hold + '): ' + name);
      } else {
        derivedTabs.push(name + ' (' + hold + ')');
        Logger.log('Kept over-age sheet that still owes something built from it: ' + name + ' -- ' + hold);
      }
    } else {
      kept++;
    }
  }
  if (derivedLock) { try { derivedLock.releaseLock(); } catch (e) { /* released with the execution */ } }
  if (holdsChanged) retentionHoldWrite_(holds);
  if (splitRemoved.length && typeof splitCreatedWrite_ === 'function') {
    splitRemoved.forEach(function (n) { delete splitRec[n]; });
    try { splitCreatedWrite_(splitRec); } catch (e) { Logger.log('split record update failed: ' + e); }
  }
  splitWaiting.sort();
  unimported.sort();
  owedTabs.sort();
  derivedTabs.sort();
  unchecked.sort();
  Logger.log('deleteOldCDRSheets: deleted ' + deleted + ', kept ' + kept
    + (held ? ', held for recovery ' + held : '')
    + (unimported.length ? ', kept NOT-imported ' + unimported.length + ' (' + unimported.join(', ') + ')' : '')
    + (owedTabs.length ? ', kept capture-OWED ' + owedTabs.length + ' (' + owedTabs.join(', ') + ')' : '')
    + (derivedTabs.length ? ', kept build-OWED ' + derivedTabs.length + ' (' + derivedTabs.join(', ') + ')' : '')
    + (unchecked.length ? ', kept not-yet-checked ' + unchecked.length + ' (' + unchecked.join(', ') + ')' : '')
    + (splitRemoved.length ? ', removed rebuilt split ' + splitRemoved.length : '')
    + (splitWaiting.length ? ', kept split awaiting rebuild ' + splitWaiting.length + ' (' + splitWaiting.join(', ') + ')' : '')
    + (historyError ? ' -- history check FAILED: ' + historyError : '')
    + ' (cutoff ' + RETENTION_CUTOFF_DAYS + 'd).');
  return { deleted: deleted, kept: kept, held: held, unimported: unimported, owed: owedTabs,
           derived: derivedTabs, unchecked: unchecked, historyError: historyError,
           splitRemoved: splitRemoved, splitWaiting: splitWaiting };
}

/** Time-trigger handler: prune + a Pipeline Health row per run (C-3). */
function runRetentionPrune_() {
  var t0 = Date.now();
  try {
    var res = deleteOldCDRSheets();
    try {
      if (typeof logPipelineHealthWithFallback_ === 'function') {
        logPipelineHealthWithFallback_(null, {
          step: 'retentionPrune',
          // PIPE-2: a failed history check means retention is NOT being
          // enforced (every unproven tab was kept) -- that is a failure. A tab
          // merely kept because it was never imported is named, not failed:
          // the stall that caused it already logged its own failure
          // (autoImport / autoImport:parked).
          status: res.historyError ? 'failure' : 'success',
          rows: res.deleted,
          durationMs: Date.now() - t0,
          notes: 'deleted ' + res.deleted + ' Call_Legs sheet(s), ' + res.kept
            + ' within the ' + RETENTION_CUTOFF_DAYS + 'd window'
            + (res.held ? ', ' + res.held + ' held for recovery (ING-5)' : '')
            + (res.unimported && res.unimported.length
              ? ', KEPT ' + res.unimported.length + ' never-imported (PIPE-2): '
                + res.unimported.join(', ') + ' -- import (Manual Processing) or delete by hand'
              : '')
            + (res.owed && res.owed.length
              ? ', KEPT ' + res.owed.length + ' still owed a per-call capture (F9: Neon Mirror Queue, the '
                + 'catch-up ledger, or the bulk run\'s Neon copy): ' + res.owed.join(', ')
              : '')
            // OFB-4: named, not failed -- the build or capture that failed
            // logged its own failure row on the day.
            + (res.derived && res.derived.length
              ? ', KEPT ' + res.derived.length + ' still owed something built from the tab (OFB-4): '
                + res.derived.join(', ') + ' -- CDR Tools -> Make a date whole, or delete the tab by hand'
              : '')
            + (res.unchecked && res.unchecked.length
              ? ', ' + res.unchecked.length + ' over-age tab(s) wait for the next run\'s last-chance check: '
                + res.unchecked.join(', ')
              : '')
            // FO-261-14: split tabs follow the split's rule (option a, no per-call catch-up).
            + (res.splitRemoved && res.splitRemoved.length
              ? ', ' + res.splitRemoved.length + ' rebuilt split tab(s) removed' : '')
            + (res.splitWaiting && res.splitWaiting.length
              ? ', KEPT ' + res.splitWaiting.length + ' split tab(s) not yet rebuilt (SPL-1 -- run Bulk Export for them): '
                + res.splitWaiting.join(', ')
              : '')
            + (res.historyError ? ' | history check failed, nothing unproven deleted: ' + res.historyError : ''),
        });
      }
    } catch (logErr) { /* best-effort */ }
  } catch (e) {
    var msg = (e && e.message) ? e.message : String(e);
    Logger.log('runRetentionPrune_ failed: ' + msg);
    try {
      if (typeof logPipelineHealthWithFallback_ === 'function') {
        logPipelineHealthWithFallback_(null, {
          step: 'retentionPrune',
          status: 'failure',
          rows: null,
          durationMs: Date.now() - t0,
          notes: msg,
        });
      }
    } catch (logErr) { /* best-effort */ }
  }
  // HST-1: the nightly run is the History Status tab's guaranteed refresh (the
  // prune's own catch-ups just changed what several dates are owed). Never throws.
  if (typeof historyStatusPublishSafe_ === 'function') historyStatusPublishSafe_('nightly prune');
}

/** Menu/editor wrapper (the runNeonMirrorNow naming precedent). */
function runRetentionPruneNow() { runRetentionPrune_(); }

function installRetentionPruneTrigger() {
  uninstallRetentionPruneTrigger();
  ScriptApp.newTrigger('runRetentionPrune_').timeBased().everyDays(1).atHour(3).create();
  Logger.log('Retention prune trigger installed (runRetentionPrune_, daily ~3 AM). '
    + 'If a hand-made trigger on deleteOldCDRSheets exists, delete it in the '
    + 'Triggers panel so the prune does not run twice (harmless but noisy).');
}

function uninstallRetentionPruneTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runRetentionPrune_') ScriptApp.deleteTrigger(t);
  });
  Logger.log('Retention prune trigger removed (if it existed).');
}
