// ============================================================================
// DQE Drill-Down Tool
// ----------------------------------------------------------------------------
// Opens a sidebar (CDR Tools -> Trace a Cell -> "DQE cell -> source rows")
// showing the Raw Data rows contributing to a selected metric in the DQE
// Historical Data sheet.
//
// Features:
//   - Refresh button (re-reads current selection)
//   - Search box (highlights matching rows without hiding others)
//   - Filter buttons (All / Missed / Answered / With talk time)
//   - Sort dropdown (Time / Talk time / Caller name)
//   - Aggregate summary at top of results
//   - Grouping by parent Call ID (with cross-group sort support)
//   - "Outside hours" near-miss rows shown dimmed by default
//   - "Show rejected rows" mode showing all rows that almost matched
// ============================================================================


// -- Window constants (PST seconds since midnight) ---------------------------
// 6:30 AM-3:00 PM PST = 8:30 AM-5:00 PM CST (6:00 PST / 8:00 CST for the CSR
// queue family's legs, R49 -- the per-queue floor below)
var DQE_DD_WINDOW_START = (6 * 60 + 30) * 60;
var DQE_DD_WINDOW_END   = 15 * 60 * 60;
// R49: the CSR queue family floors at 6:00 instead (owner ruling 2026-09-16).
// The build's copies are DQE_EARLY_WINDOW_START / DQE_EARLY_QUEUES; both pairs
// are pinned equal by cross-file-pins, because this sidebar exists to certify
// the build's numbers and has contradicted them three times by drifting.
var DQE_DD_EARLY_WINDOW_START = 6 * 60 * 60;
var DQE_DD_EARLY_QUEUES = ["A_Q_CSR", "A_Q_Intake", "Backup CSR", "A_Q_Spanish"];
// F39 (cycle 261): the K..AC half-hour slots, mirroring the build's
// DQE_TIME_SLOTS -- slot i (col 11 + i) is [6:00 + 30i min, +30 min) PST.
// Drilling a slot cell lists only the missed legs that START in it; the build
// fills the cell from its in-window missed legs the same way.
var DQE_DD_SLOT_FIRST = 6 * 60 * 60;
var DQE_DD_SLOT_SEC   = 30 * 60;


// -- Menu --------------------------------------------------------------------
// The project's single onOpen lives in "CDR Tools menu.js"; the entry point
// below is an item in its "Trace a Cell" submenu (it once had its own one-item
// "DQE Tools" menu, installed from there by a helper). Never add a second
// top-level `function onOpen()` here -- Apps Script shares one global scope,
// so it would silently override the canonical one.


// -- Entry point: open sidebar -----------------------------------------------

function showDQEDrilldownSidebar() {
  var ss    = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getActiveSheet();
  var ui    = SpreadsheetApp.getUi();

  if (sheet.getName() !== 'DQE Historical Data') {
    ui.alert('Please select a cell in the "DQE Historical Data" sheet first.');
    return;
  }

  var html = HtmlService.createTemplateFromFile('DQEDrilldownSidebar')
    .evaluate()
    .setTitle('DQE Drill-Down')
    .setWidth(400);

  SpreadsheetApp.getUi().showSidebar(html);
}


// -- Read current selection (called from sidebar Refresh button) -------------

function getCurrentSelectionContext() {
  var ss    = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getActiveSheet();

  if (sheet.getName() !== 'DQE Historical Data') {
    return { error: 'Please select a cell in the "DQE Historical Data" sheet.' };
  }

  var cell = sheet.getActiveCell();
  var row  = cell.getRow();
  var col  = cell.getColumn();

  if (row < 2) {
    return { error: 'Please select a data cell, not the header row.' };
  }

  var rowVals     = sheet.getRange(row, 1, 1, sheet.getLastColumn()).getDisplayValues()[0];
  var dateStr     = rowVals[1];
  var agentName   = rowVals[2];
  var metricLabel = sheet.getRange(1, col).getValue();
  var metricValue = cell.getDisplayValue();

  if (!dateStr || !agentName) {
    return { error: 'Selected row is missing date or agent name.' };
  }

  return {
    dateStr:     dateStr,
    agentName:   agentName,
    column:      col,
    metricLabel: metricLabel,
    metricValue: metricValue
  };
}


// -- Server-side data fetcher ------------------------------------------------

/** TOOL-5: a display date ("M/D/YYYY", zero-padded or not, or ISO) -> 'YYYY-MM-DD'; else the trimmed input. */
function drillDayKey_(s) {
  var t = String(s == null ? '' : s).trim();
  var iso = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return iso[1] + '-' + ('0' + Number(iso[2])).slice(-2) + '-' + ('0' + Number(iso[3])).slice(-2);
  var p = t.split('/');
  if (p.length === 3 && /^\d+$/.test(p[0]) && /^\d+$/.test(p[1]) && /^\d+$/.test(p[2])) {
    var y = p[2].length === 2 ? 2000 + Number(p[2]) : Number(p[2]);
    return y + '-' + ('0' + Number(p[0])).slice(-2) + '-' + ('0' + Number(p[1])).slice(-2);
  }
  return t;
}

function getDQEDrilldownRows(params) {
  var dateStr     = params.dateStr;
  var agentName   = params.agentName;
  var column      = params.column;
  var showAllRejects = !!params.showAllRejects;

  // F12 (broad-scan 2026-10-14): a queue-SENTINEL row (INV-23) -- agent name
  // is a queue id -- holds that queue's abandoned calls that rang NO agent.
  // It has no agent legs, so the drill used to answer "No source rows match",
  // which reads as "the build counted nothing". Say what the row is and where
  // its calls are; re-deriving the build's queue-only rule here would be a
  // fifth hand-mirrored rule set to keep in step.
  var sentinelM = String(agentName || '').trim().match(/^(A_Q_[\w&]+|Backup CSR)$/);
  if (sentinelM) {
    return { error: '"' + sentinelM[1] + '" is a queue row, not an agent (INV-23): it holds the queue\'s '
      + 'abandoned calls that rang no agent, so there are no agent legs for this drill to list. '
      + 'Its calls are the parent legs that reached the queue -- in Raw Data, filter column L '
      + '(callee name) for "' + sentinelM[1] + '" on ' + dateStr + ' and keep the abandoned ones '
      + 'waiting over 60 seconds.' };
  }

  var ss       = SpreadsheetApp.getActiveSpreadsheet();
  var rawSheet = ss.getSheetByName('Raw Data');
  if (!rawSheet) return { error: '"Raw Data" sheet not found.' };

  var lastRow = rawSheet.getLastRow();
  if (lastRow < 2) return { error: 'Raw Data is empty.' };

  var data     = rawSheet.getRange(2, 1, lastRow - 1, 26).getDisplayValues();
  var timeVals = rawSheet.getRange(2, 7, lastRow - 1, 2).getDisplayValues();

  // TOOL-5 (broad-scan 2026-10-12): Raw Data holds ONE imported day. Drilling a
  // DQE cell from any other date used to come back "no matching rows" --
  // read as "the build counted nothing" during exactly the investigation this
  // tool serves. Say which day Raw Data holds and how to load the other one.
  // Days compare on a normalized key, so "3/9/2026" (col B display) and
  // "03/09/2026" (Raw Data's start-time display) are the same day.
  var dayKey = drillDayKey_(dateStr);
  var rawDays = {};
  for (var di = 0; di < data.length; di++) {
    var dk = drillDayKey_(String(data[di][2]).trim().split(' ')[0]);
    if (dk) rawDays[dk] = (rawDays[dk] || 0) + 1;
  }
  if (!rawDays[dayKey]) {
    var held = Object.keys(rawDays).sort(function (a, b) { return rawDays[b] - rawDays[a]; });
    return { error: 'Raw Data holds ' + (held.length ? held.slice(0, 2).join(' / ') : 'no dated rows')
      + ', not ' + dateStr + '. The drill-down traces the day currently in Raw Data -- re-import '
      + dateStr + ' (CDR Import: Manual Export) to load it, then drill this cell again.' };
  }

  // F24: the DQE row's Agent Name (col C) is the CANONICAL roster form -- the
  // pipeline rewrites paren-variants / aliases before writing (INV-24). Raw
  // Data col L (callee name) is NOT canonicalized, so a raw exact-match here
  // ("Roman Paulose" vs the canonical "Roman (Robin) Paulose", or any aliased
  // name) returned "no matching rows" / undercounted talk time -- defeating
  // the verification tool for exactly the agents most likely to be checked.
  // Reuse the pipeline's own roster map (alias > exact-roster > single
  // paren-strip) so the drill-down matches on the same canonical form the
  // build wrote. Best-effort: loadRosterCanonicalNames_ returns empty maps if
  // the roster sheet is missing, making canonicalize_ an identity no-op
  // (behavior unchanged from before this fix).
  var ROSTER_CANONICAL = loadRosterCanonicalNames_(rawSheet);
  function canonicalize_(rawName) {
    if (!rawName) return rawName;
    if (ROSTER_CANONICAL.aliasMap && ROSTER_CANONICAL.aliasMap[rawName]) {
      return ROSTER_CANONICAL.aliasMap[rawName];
    }
    if (ROSTER_CANONICAL.canonicalSet[rawName]) return rawName;
    // R8-D4: mirror the build's FULL strip+flatten UNION (INV-24), not just
    // the strip key. The build's canonicalizeAgentName unions candidates
    // from BOTH normalized forms of the incoming name and canonicalizes on
    // a unique roster match; this copy had only the strip form, so a
    // paren-carrying feed name whose roster match is via FLATTEN (feed
    // "Ana (Maria) Lopez" vs roster "Ana Maria Lopez") canonicalized in
    // the build but NOT here -- the verification sidebar reported false
    // "no matching rows" for exactly the agents F24 was written to fix.
    var stripped  = String(rawName).replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    var flattened = String(rawName).replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
    var keys = [stripped, flattened];
    var seen = {};
    var cands = [];
    for (var k = 0; k < keys.length; k++) {
      var list = keys[k] && ROSTER_CANONICAL.strippedMap[keys[k]];
      if (!list) continue;
      for (var j = 0; j < list.length; j++) {
        if (!seen[list[j]]) { seen[list[j]] = true; cands.push(list[j]); }
      }
    }
    if (cands.length === 1) return cands[0];
    return rawName;
  }

  var metricType = columnToMetric(column);
  if (!metricType) return { error: 'This column is not drillable.' };
  // F39: a K..AC slot cell is the missed legs of ONE half hour, not the day.
  var colNum = parseInt(column, 10);
  var slotIdx = (colNum >= 11 && colNum <= 29) ? colNum - 11 : null;
  var slotStart = slotIdx === null ? null : DQE_DD_SLOT_FIRST + slotIdx * DQE_DD_SLOT_SEC;

  // Does this metric apply a time window? F-13: the build windows Unique
  // (uniqueParentCalls from windowLegs), TTT and ATT too (the Bug 1/2
  // fixes) -- the drill previously windowed only rung/missed/answered, so
  // drilling col E/I/J included all-day legs, over-counted vs the stored
  // cell, and rendered false "mismatch" flags on exactly the numbers this
  // tool exists to verify. Abandoned (AD/AE/AF) and queue-exts stay
  // all-day, matching the build (conventions.md: abandoned columns do not
  // apply the work window; queueExts come from all-day legs).
  var usesWindow = (metricType === 'rung' || metricType === 'missed'
    || metricType === 'answered' || metricType === 'unique'
    || metricType === 'ttt' || metricType === 'att');

  // Build parentMap with calleeName per leg so we can compute agent-specific
  // talk time (instead of parent.talkSec which is max across all legs and
  // incorrectly attributes other agents' time to whoever is being drilled into).
  var parentMap = {};
  for (var p = 0; p < data.length; p++) {
    var pid = String(data[p][14]).trim();
    if (pid !== 'N/A' && pid !== '') continue;
    var pcid       = String(data[p][0]).trim();
    var plid       = parseInt(data[p][1]) || 0;
    var ptalk      = timeToSecLocal(timeVals[p] ? timeVals[p][0] : '');
    var pcall      = timeToSecLocal(timeVals[p] ? timeVals[p][1] : '');
    var pabn       = String(data[p][24]).trim() === 'Abandoned';
    var pCalleeNm  = canonicalize_(String(data[p][11]).trim());   // F24: match canonical roster form
    // TT-1: the build's S2C-1 fallback reads the CALLER side of an
    // external-callee leg -- keep the same three facts here.
    var pCallerNm  = canonicalize_(String(data[p][9]).trim());
    var pCalleeExt = String(data[p][10]).replace(/\D/g, '').length >= 10;
    var pCallerExt = String(data[p][8]).replace(/\D/g, '').length >= 10;
    if (!parentMap[pcid]) parentMap[pcid] = { legs: [], abandoned: false };
    parentMap[pcid].legs.push({ legId: plid, talkSec: ptalk, callSec: pcall, calleeName: pCalleeNm,
                                callerName: pCallerNm, calleeExternal: pCalleeExt, callerExternal: pCallerExt,
                                abandoned: pabn });
    if (pabn) parentMap[pcid].abandoned = true;
  }
  for (var pk in parentMap) {
    var entry = parentMap[pk];
    entry.legs.sort(function(a, b) { return a.legId - b.legId; });
    // F-13: waitSec = the ABANDONED leg's wait, not legs[0] -- the build's
    // IVR-routing fix (menu leg 0 is typically <15s; the queue leg that
    // actually abandoned carries the real hold). The old legs[0] read made
    // the drill's `waitSec > 60` abandoned filter drop IVR-routed abandons
    // the build counts. Single-leg / non-routed parents: find returns leg 0
    // = unchanged.
    var abandonedLeg = null;
    for (var al = 0; al < entry.legs.length; al++) {
      if (entry.legs[al].abandoned) { abandonedLeg = entry.legs[al]; break; }
    }
    entry.waitSec = abandonedLeg ? abandonedLeg.callSec
      : (entry.legs.length ? entry.legs[0].callSec : 0);
    entry.talkSec = entry.legs.length
      ? Math.max.apply(null, entry.legs.map(function(l) { return l.talkSec; }))
      : 0;
  }

  // Helper: find this specific agent's actual talk time on a parent call
  // by matching col L (callee name) on the parent legs.
  function findAgentTalkOnParent(parentCallId, agent) {
    var parent = parentMap[parentCallId];
    if (!parent) return 0;
    var maxTalk = 0;
    for (var i = 0; i < parent.legs.length; i++) {
      var leg = parent.legs[i];
      if (leg.calleeName === agent && leg.talkSec > maxTalk) {
        maxTalk = leg.talkSec;
      }
    }
    if (maxTalk > 0) return maxTalk;
    // TT-1: the build's FALLBACK (buildDQEHistoricalData.js) -- the agent's own
    // Outgoing leg to an external number, only where the callee rule found no
    // talk. Parity-pinned by dqe-drilldown-parity.test.js.
    for (var j = 0; j < parent.legs.length; j++) {
      var fl = parent.legs[j];
      if (fl.calleeExternal && !fl.callerExternal && fl.callerName === agent && fl.talkSec > maxTalk) {
        maxTalk = fl.talkSec;
      }
    }
    return maxTalk;
  }

  // P9 (R18e mirrored from buildDQEHistoricalData): EXTENSION -> QUEUE-NAME
  // map from the same DAY's queue-callee legs, so a leg whose col W lost its
  // A_Q_* prefix (the Field-Ops-Power provider-config shape) is recognized
  // here exactly like the build recognizes it. Without this the sidebar
  // rejected legs the pipeline COUNTS -- false "Found N vs Dashboard X"
  // mismatches during precisely the incident this tool exists to debug.
  var queueNameByExt = {};
  for (var qi = 0; qi < data.length; qi++) {
    if (drillDayKey_(String(data[qi][2]).trim().split(' ')[0]) !== dayKey) continue;
    var qExt  = String(data[qi][10]).trim();
    var qName = String(data[qi][11]).trim();
    if (!/^\d+$/.test(qExt)) continue;
    if (!/^(A_Q_[\w&]+|Backup CSR)$/.test(qName)) continue;
    queueNameByExt[qExt] = qName;
  }

  // Walk every row, applying filters
  var matches       = [];   // rows that count toward the metric
  var nearMisses    = [];   // rows rejected only by time window (shown dimmed by default)
  var rejected      = [];   // all other rejected rows (only shown in showAllRejects mode)
  var rejectReasons = {};

  for (var i = 0; i < data.length; i++) {
    var row = data[i];

    var rowDateStr = String(row[2]).trim().split(' ')[0];
    if (drillDayKey_(rowDateStr) !== dayKey) continue;   // TOOL-5: normalized day

    var rowAgent = canonicalize_(String(row[11]).trim());   // F24: match canonical roster form
    if (rowAgent !== agentName) continue;

    var partial = buildRowEntry(row, timeVals[i], i);

    var w = String(row[22]).trim();
    // T-6: the IMP-8 boundary regex, matching the build's Pass-2/Pass-4 gate
    // (buildDQEHistoricalData). The old loose /A_Q_\w+/ stopped at '&' and
    // matched MID-TOKEN (e.g. UDC_A_Q_Main), so this verification sidebar
    // accepted legs the build rejects -- false "Found N vs Dashboard X ✗"
    // mismatches on exactly the tool meant to certify the numbers.
    // R49: capture the NAME, not just a boolean -- the work-window floor is now
    // per queue, so the drill has to know WHICH queue delivered the leg or it
    // contradicts the build on every CSR-family early call.
    var qM = w.match(/(?:^|[^\w&])(A_Q_[\w&]+|Backup CSR)/);
    var rowQueue = qM ? qM[1] : null;
    var hasQueue = !!rowQueue;
    // P9/R18e: col W wins when it matches; otherwise recover the
    // mislabeled-queue shape via CALLER "CallQueue (NNN)" resolved through
    // today's ext map -- both conditions must hold, same as the build.
    if (!hasQueue) {
      var cqM = String(row[8]).trim().match(/^CallQueue\s*\((\d+)\)$/i);
      if (cqM && queueNameByExt[cqM[1]]) { hasQueue = true; rowQueue = queueNameByExt[cqM[1]]; }
    }
    if (!hasQueue) {
      addRejected(rejected, rejectReasons, partial, 'No queue context (col W)');
      continue;
    }

    var k = String(row[10]).trim();
    if (/^CallForking/i.test(k)) {
      addRejected(rejected, rejectReasons, partial, 'CallForking duplicate leg (col K)');
      continue;
    }

    var missed   = String(row[23]).trim() === 'Missed';
    var answered = String(row[25]).trim() === 'Answered';

    // Status check (depends on metric type)
    var statusOK = true;
    var statusReason = null;
    if (metricType === 'missed' && !missed) {
      statusOK = false;
      statusReason = 'Not missed (col X)';
    } else if (metricType === 'answered' && !answered) {
      statusOK = false;
      statusReason = 'Not answered (col Z)';
    } else if ((metricType === 'ttt' || metricType === 'att') && !answered) {
      statusOK = false;
      statusReason = 'Not answered (col Z)';
    }

    if (!statusOK) {
      addRejected(rejected, rejectReasons, partial, statusReason);
      continue;
    }

    // Time window check (only for window-based metrics)
    if (usesWindow) {
      var startPST = displayToTimeSecLocal(partial.startTime);
      // P20: the build EXCLUDES unparseable-start legs from windowed metrics
      // (they land in the F9 unparsedStartCount warning, not windowLegs); the
      // sidebar used to fall through and COUNT them, over-reporting vs the
      // stored cell during exactly the timestamp-format drift that produces
      // such legs at scale.
      if (startPST === null) {
        addRejected(rejected, rejectReasons, partial,
          'Unparseable start time (build excludes it from windowed metrics)');
        continue;
      }
      // R49: the FLOOR is per queue, mirroring dqeWindowStartForQueue_ in the
      // build. Keeping the flat 6:30 here would make the drill report a
      // CSR-family early leg as a near-miss while the build counted it --
      // the drift shape this sidebar has already produced three times.
      var ddFloor = (rowQueue && DQE_DD_EARLY_QUEUES.indexOf(rowQueue) !== -1)
        ? DQE_DD_EARLY_WINDOW_START
        : DQE_DD_WINDOW_START;
      if (startPST !== null && (startPST < ddFloor || startPST >= DQE_DD_WINDOW_END)) {
        // Near-miss: passes everything except time window
        partial._outsideWindow = true;
        nearMisses.push(partial);
        continue;
      }
      // F39: inside the window but in another half hour of the day.
      if (slotStart !== null && (startPST < slotStart || startPST >= slotStart + DQE_DD_SLOT_SEC)) {
        addRejected(rejected, rejectReasons, partial, 'Another half-hour slot (this cell is '
          + secToHMSLocal(slotStart + 2 * 3600).slice(0, -3) + '–'
          + secToHMSLocal(slotStart + DQE_DD_SLOT_SEC + 2 * 3600).slice(0, -3) + ' CST)');
        continue;
      }
    }

    matches.push(partial);
  }

  // F11 (broad-scan 2026-10-14): col E counts only REAL parents -- the build
  // drops an empty or literal 'N/A' parent id (REP-4), but dedupeByParent
  // keyed every such row on 'N/A' and counted ONE phantom parent for them.
  if (metricType === 'unique') {
    matches = matches.filter(function (m) {
      if (m.parentCallId && m.parentCallId !== 'N/A') return true;
      addRejected(rejected, rejectReasons, m, 'No parent call (col O) -- not a unique parent in the build');
      return false;
    });
  }

  // Dedupe by parent for unique/ttt/att (only matches, not near-misses)
  if (metricType === 'unique' || metricType === 'ttt' || metricType === 'att') {
    matches = dedupeByParent(matches);
  }

  // Abandoned filter. F11: mirror what the build WRITES, per column -- it
  // used to keep every leg (answered ones too) on an abandoned parent, so
  // Found-N disagreed with all three cells:
  //   AE / AF (31, 32): one entry per MISSED leg on an abandoned parent with
  //     a parseable start time (the paired, chronological list);
  //   AD (30): those same entries, then each abandoned parent the agent
  //     touched WITHOUT such a leg, once (the appended unpaired ids).
  if (metricType === 'abandoned') {
    var onAban = matches.filter(function(m) {
      var pm = parentMap[m.parentCallId];
      return pm && pm.abandoned && pm.waitSec > 60;
    });
    var paired = onAban.filter(function (m) {
      return m.missed && displayToTimeSecLocal(m.startTime) !== null;
    });
    if (parseInt(column, 10) === 30) {
      var pairedParent = {}, unpairedSeen = {};
      paired.forEach(function (m) { pairedParent[m.parentCallId] = true; });
      var unpaired = onAban.filter(function (m) {
        if (pairedParent[m.parentCallId] || unpairedSeen[m.parentCallId]) return false;
        unpairedSeen[m.parentCallId] = true;
        return true;
      });
      matches = paired.concat(unpaired);
    } else {
      matches = paired;
    }
  }

  // Compute summary based on matches only (agent-specific talk time)
  var summary = computeSummary(matches, parentMap, agentName, findAgentTalkOnParent);

  // Group by parent for normal display (matches + near-misses combined),
  // attaching agent-specific talk time to each group header
  var displayRows = showAllRejects
    ? rejected
    : matches.concat(nearMisses);

  var groups = groupByParent(displayRows, parentMap, agentName, findAgentTalkOnParent);

  return {
    metricType:       metricType,
    rowCount:         matches.length,
    nearMissCount:    nearMisses.length,
    rejectedCount:    rejected.length,
    rejectReasons:    rejectReasons,
    summary:          summary,
    groups:           groups,
    showAllRejects:   showAllRejects,
    usesWindow:       usesWindow,
    slotStartPST:     slotStart   // F39: null unless a K..AC slot cell was drilled
  };
}


// -- Helpers used by the fetcher ---------------------------------------------

function addRejected(rejected, reasonMap, row, reason) {
  row._rejectReason = reason;
  rejected.push(row);
  reasonMap[reason] = (reasonMap[reason] || 0) + 1;
}

function dedupeByParent(rows) {
  var seen = {};
  return rows.filter(function(r) {
    var key = r.parentCallId || ('row_' + r.rowNum);
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
}

function buildRowEntry(row, timeRow, idx) {
  var missed    = String(row[23]).trim() === 'Missed';
  var answered  = String(row[25]).trim() === 'Answered';
  var talkTimeS = timeRow ? timeRow[0] : '';
  var talkSec   = timeToSecLocal(talkTimeS);

  return {
    rowNum:         idx + 2,
    callId:         String(row[0]),
    legId:          String(row[1]),
    startTime:      String(row[2]),
    direction:      String(row[5]),
    callerI:        String(row[8]),
    callerName:     String(row[9]),
    calleeK:        String(row[10]),
    calleeName:     String(row[11]),
    parentCallId:   String(row[14]).trim(),
    callerIdW:      String(row[22]),
    missed:         missed,
    answered:       answered,
    talkTime:       talkTimeS,
    talkSec:        talkSec,
    _outsideWindow: false,
    _rejectReason:  null
  };
}


// -- Aggregate summary computation -------------------------------------------

function computeSummary(matches, parentMap, agentName, findAgentTalkOnParent) {
  if (!matches.length) return null;

  var totalTalk     = 0;
  var answeredCount = 0;
  var missedCount   = 0;
  var queueExts     = {};
  var hourBuckets   = {};
  var talkSeenPids  = {}; // dedupe per parent so multi-leg agents aren't double-counted

  matches.forEach(function(m) {
    if (m.answered) {
      answeredCount++;
      if (m.parentCallId && !talkSeenPids[m.parentCallId]) {
        var agentTalk = findAgentTalkOnParent(m.parentCallId, agentName);
        if (agentTalk > 0) {
          totalTalk += agentTalk;
          talkSeenPids[m.parentCallId] = true;
        }
      }
    }
    if (m.missed) missedCount++;

    var ext = null;
    var paren = m.callerI.match(/^CallQueue\s*\((\d+)\)$/i);
    if (paren) ext = paren[1];
    else if (/^\d+$/.test(m.callerI.trim())) ext = m.callerI.trim();
    if (ext) queueExts[ext] = (queueExts[ext] || 0) + 1;

    var timePart = m.startTime.split(' ')[1];
    if (timePart) {
      var hour = parseInt(timePart.split(':')[0]) || 0;
      var cstHour = (hour + 2) % 24;
      hourBuckets[cstHour] = (hourBuckets[cstHour] || 0) + 1;
    }
  });

  var hourList = Object.keys(hourBuckets)
    .map(function(h) { return { hour: parseInt(h), count: hourBuckets[h] }; })
    .sort(function(a, b) { return a.hour - b.hour; });

  var extList = Object.keys(queueExts)
    .map(function(e) { return { ext: e, count: queueExts[e] }; })
    .sort(function(a, b) { return b.count - a.count; });

  return {
    totalRows:     matches.length,
    answeredCount: answeredCount,
    missedCount:   missedCount,
    totalTalkSec:  totalTalk,
    totalTalkStr:  secToHMSLocal(totalTalk),
    queueExts:     extList,
    hourBuckets:   hourList
  };
}


// -- Group rows by parent Call ID --------------------------------------------

function groupByParent(matches, parentMap, agentName, findAgentTalkOnParent) {
  var groups  = {};
  var ordered = [];

  matches.forEach(function(m) {
    var pid = m.parentCallId || ('(none)_' + m.callId);
    if (!groups[pid]) {
      var pm = parentMap[pid];
      // Agent-specific talk time for this parent call
      var agentTalkSec = (pm && m.parentCallId)
        ? findAgentTalkOnParent(m.parentCallId, agentName) : 0;
      groups[pid] = {
        parentCallId:    m.parentCallId || '(no parent)',
        parentExists:    !!pm,
        parentTalkSec:   pm ? pm.talkSec : 0,
        parentTalkStr:   pm ? secToHMSLocal(pm.talkSec) : '',
        agentTalkSec:    agentTalkSec,
        agentTalkStr:    secToHMSLocal(agentTalkSec),
        parentWaitSec:   pm ? pm.waitSec : 0,
        parentWaitStr:   pm ? secToHMSLocal(pm.waitSec) : '',
        parentAbandoned: pm ? pm.abandoned : false,
        legs:            []
      };
      ordered.push(pid);
    }
    groups[pid].legs.push(m);
  });

  return ordered.map(function(pid) { return groups[pid]; });
}


// -- Jump to specific Raw Data row -------------------------------------------

function jumpToRawDataRow(rowNum) {
  var ss       = SpreadsheetApp.getActiveSpreadsheet();
  var rawSheet = ss.getSheetByName('Raw Data');
  if (!rawSheet) return;
  ss.setActiveSheet(rawSheet);
  rawSheet.setActiveRange(rawSheet.getRange(rowNum, 1));
}


// -- Local helpers -----------------------------------------------------------

function timeToSecLocal(val) {
  if (!val) return 0;
  var str = String(val).trim();
  if (!str || str === '0') return 0;
  var parts = str.split(':');
  if (parts.length < 2) return 0;
  return (parseInt(parts[0]) || 0) * 3600
       + (parseInt(parts[1]) || 0) * 60
       + (parseInt(parts[2]) || 0);
}

function displayToTimeSecLocal(str) {
  if (!str) return null;
  var parts = String(str).trim().split(' ');
  if (parts.length < 2) return null;
  var t = parts[1].split(':');
  if (t.length < 2) return null;
  return (parseInt(t[0]) || 0) * 3600
       + (parseInt(t[1]) || 0) * 60
       + (parseInt(t[2]) || 0);
}

function secToHMSLocal(sec) {
  var s   = Math.max(0, Math.round(sec));
  var h   = Math.floor(s / 3600);
  var m   = Math.floor((s % 3600) / 60);
  var rem = s % 60;
  return h + ':' + String(m).padStart(2,'0') + ':' + String(rem).padStart(2,'0');
}

function columnToMetric(col) {
  col = parseInt(col, 10);
  if (isNaN(col)) return null;
  if (col === 4)                              return 'queue_exts';
  if (col === 5)                              return 'unique';
  if (col === 6)                              return 'rung';
  if (col === 7)                              return 'missed';
  if (col === 8)                              return 'answered';
  if (col === 9)                              return 'ttt';
  if (col === 10)                             return 'att';
  if (col >= 11 && col <= 29)                 return 'missed';
  if (col === 30 || col === 31 || col === 32) return 'abandoned';
  return null;
}