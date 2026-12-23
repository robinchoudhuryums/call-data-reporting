// ============================================================================
// buildDQEHistoricalData.gs
// ----------------------------------------------------------------------------
// Builds per-agent DQE metrics from Raw Data and writes them to the
// "DQE Historical Data" sheet. After successful sheet write, mirrors the
// same rows to the Neon dqe_history table (Phase 3).
//
// Lives in the CDR Report Apps Script project.
// Requires: neonWrite.gs (writeDQERowsToNeon, notifyNeonWriteFailure,
//           parseDateForNeon — inlined in neonWrite.gs per INV-16)
// ============================================================================

// ── Constants (module-level so they don't re-allocate on every call) ─────────

const DQE_EXCLUDED_AGENTS = [
  "Introduction - New", "Normal Call Menu - New", "Normal Call Menu", "A_Q_CSR",
  "Backup CSR", "A_Q_Intake", "A_Q_FieldOps", "A_Q_Sales", "A_Q_Manual_Mobility",
  "UDC_A_Q_Main", "Universal Dialysis Center", "N/A", "Phone Number Phase Out",
  "Website Introduction", "Website Normal Call Menu", "Rajesh Patel", "UUC_A_Q_Main",
  "A_Q_Denials", "A_Q_Service", "Universal Urgent Care", "PAP Advt", "A_Q_PAP",
  "A_Q_Billing", "Ryan Antao", "Sunil Kurian", "A_Q_PAK", "A_Q_AfterHours",
  "Normal Call Menu Hawaii", "Introduction Hawaii", "A_Q_FieldOps_Power", "Ripal Amin",
  "A_Q_Spanish", "Shagun Shastri", "A_Q_PowerChairs", "A_Q_Resupply",
  "A_Q_BackUp_FieldOps", "A_Q_Eligibility_MM&R",
  // 2026-09-03 owner ruling: three more pseudo-agents seen in the zero-talk scan.
  "Introduction New", "8x8 Test Queue", "8x8 Test"
];

const DQE_CSR_QUEUES = ["A_Q_CSR", "A_Q_Intake", "Backup CSR"];

// Raw Data column indices (0-based), new CDR dataset
const DQE_C = {
  CALL_ID:     0, LEG_ID:      1, START_TIME:  2,
  DIRECTION:   5, TALK_TIME:   6, CALL_TIME:   7,
  CALLER:      8, CALLER_NAME: 9, CALLEE:      10, CALLEE_NAME: 11,
  PARENT_CALL: 14, CALLER_ID:  22,
  MISSED:      23, ABANDONED:  24, ANSWERED:   25
};

const DQE_PST_TO_CST   = 7200;
const DQE_WINDOW_START = (6 * 60 + 30) * 60;
const DQE_WINDOW_END   = 15 * 60 * 60;
// Batch 3 (owner note #5, 2026-09-10): the AFTER-HOURS window is the half-hour
// after the work window -- [DQE_WINDOW_END, DQE_AFTER_HOURS_END) = 3:00-3:30 PM
// PST = 5:00-5:30 PM CST, a HARD cutoff. Legs starting in it feed ONLY the two
// additive columns AJ/AK (after-hours answered + after-hours talk seconds);
// cols A..AI keep their in-window meaning byte for byte (queue-split.test.js
// pins A..AI). Its dashboard mirror is DASHBOARD_AFTER_HOURS_WINDOW
// (Config.gs), pinned against these two constants by cross-file-pins.
const DQE_AFTER_HOURS_END = (15 * 60 + 30) * 60;

// R49 (owner ruling 2026-09-16): the CSR queue family is expected on the
// phones from 8:00 AM CST / 6:00 AM PST -- half an hour before INV-06's floor,
// which was written for the departments that genuinely start at 8:30. Their
// early legs were being discarded entirely, so an answered early call earned
// nothing and an early miss cost nothing: the numbers were simply not about
// that half hour. The floor is therefore PER QUEUE, not per dept -- several of
// these agents sit on two rosters, so a dept-level rule would credit them for
// a queue that is not staffed then. SYMMETRIC by owner ruling: the early half
// hour counts answered AND missed exactly as the rest of the day does.
//
// The list is deliberately its own constant and NOT DQE_CSR_QUEUES, which
// attributes CSR Avg Abd Wait -- widening that one would move a stored
// duration on every row. A_Q_Spanish is here because all Spanish-queue members
// are CSRs (owner), even though it had no early traffic in the census window;
// the point is that it must not be the queue we silently miss.
//
// The EVENING edge is deliberately NOT widened. Those agents are not expected
// to take a call after 5:00 PM CST, so a symmetric window would penalise a miss
// that is not theirs, and an answered-only window is a rate nobody can read.
// Cols AJ/AK already capture the 3:00-3:30 PM PST answers with no missed figure
// at all -- the exact shape the owner asked for -- so that ask needs a READER,
// not a window change (Operator State #67).
const DQE_EARLY_WINDOW_START = 6 * 60 * 60;
const DQE_EARLY_QUEUES = ["A_Q_CSR", "A_Q_Intake", "Backup CSR", "A_Q_Spanish"];

/**
 * The work-window FLOOR for one leg, by the queue that delivered it. Every
 * queue keeps INV-06's 6:30 AM PST start except the CSR family, which starts at
 * 6:00. A leg with no queue name never reaches here -- the build drops it
 * earlier -- so the fallback is the standard floor, not the early one.
 */
function dqeWindowStartForQueue_(queueName) {
  return (queueName && DQE_EARLY_QUEUES.indexOf(queueName) !== -1)
    ? DQE_EARLY_WINDOW_START
    : DQE_WINDOW_START;
}

const DQE_TIME_SLOTS = Array.from({ length: 19 }, (_, i) => ({
  start: 6 * 3600 + i * 1800,
  end:   6 * 3600 + i * 1800 + 1800
}));


// ── F2 dup-guard re-mirror helper ─────────────────────────────────────────────
// Re-mirrors the already-present DQE Historical Data rows for one date into
// Neon's dqe_history. Called from the duplicate guard so a date whose first
// import couldn't reach Neon (transient outage) isn't left permanently stale.
// The sheet is authoritative; this just re-pushes what's already there, using
// the SAME positional column->field map the main build's Neon mirror uses.
//
// INV-02: read via getDisplayValues so the duration columns (I/J/AG/AH) come
// back as H:MM:SS strings -- getValues would apply the spreadsheet-vs-script
// TZ shift to those cells. The numeric count columns (E-H) are Number()-coerced
// because display values are strings. Idempotent via writeDQERowsToNeon's
// ON CONFLICT DO UPDATE.
function remirrorExistingDqeDate_(dqeSheet, offsets, callDateStr) {
  if (!offsets || !offsets.length) return;
  const firstRow = 2 + offsets[0];                       // sheet row of first match
  const lastRow  = 2 + offsets[offsets.length - 1];      // sheet row of last match
  // 35 cols since sub-queue Phase 1 (AI Queue Split). READ ONLY WHAT EXISTS:
  // getRange past getMaxColumns() THROWS, and a sheet that has not yet been
  // widened (no Phase 1 build has run on it) is still 34 wide. At width 34,
  // r[34] is undefined and the mirror maps it to '' below, so an old sheet
  // re-mirrors byte-identically to before Phase 1.
  // Batch 3: 37 since AJ/AK (after-hours); a narrower sheet yields undefined
  // for the missing cells, which mirror as NULL -- this re-mirror is an
  // AUTHORITATIVE per-date replace, so Neon then matches the sheet (F10: the
  // writer's COALESCE never sees a stored row here).
  const readWidth = Math.min(37, dqeSheet.getMaxColumns());
  const block = dqeSheet.getRange(firstRow, 1, lastRow - firstRow + 1, readWidth).getDisplayValues();
  const matched = {};
  offsets.forEach(function (o) { matched[o] = true; });   // absolute data-region offsets
  // F-16: route the coercion-prone abandoned cells through the SAME
  // sanitizers every other sheet->Neon path uses (the backfills + the
  // deferred mirror) -- AD/AE (numeric IDs) via the abandoned-ID sanitizer,
  // AF (H:MM:SS times) via the SLOT sanitizer per M3 -- so a non-force re-import of an old
  // date whose sheet rows still carry pre-protection coerced cells writes
  // the #REBUILD sentinel / recovered value instead of overwriting clean
  // dqe_history values with coerced garbage via ON CONFLICT DO UPDATE.
  // typeof-guarded because the sanitizer lives outside this INV-16 pair:
  // neonbackfill.js (cdr-report) / NeonMirror.js (cdr-import) -- present
  // in BOTH projects. Null (genuinely empty) coerces to '' to match what
  // the inline daily writer sends for empty cells.
  const saneAb = (typeof sanitizeAbandonedCellForNeon_ === 'function')
    ? function (v) { const r = sanitizeAbandonedCellForNeon_(v); return r == null ? '' : r; }
    : function (v) { return v; };
  // F-51: same treatment for the 19 slot columns (they coerce like AF).
  const saneSlot = (typeof sanitizeSlotCellForNeon_ === 'function')
    ? function (v) { const r = sanitizeSlotCellForNeon_(v); return r == null ? '' : r; }
    : function (v) { return v; };
  const neonRows = [];
  for (let i = 0; i < block.length; i++) {
    // The [first..last] window can include other-date stragglers if the
    // sheet wasn't sorted; only re-push rows that actually matched the date.
    if (!matched[offsets[0] + i]) continue;
    const r = block[i];
    neonRows.push({
      monthYear:       r[0],
      callDate:        r[1],
      agentName:       r[2],
      queueExtensions: r[3],
      totalUnique:     Number(r[4]) || 0,
      totalRung:       Number(r[5]) || 0,
      totalMissed:     Number(r[6]) || 0,
      totalAnswered:   Number(r[7]) || 0,
      ttt:             r[8],
      att:             r[9],
      slots:           r.slice(10, 29).map(saneSlot),   // F-51
      abParentIds:     saneAb(r[29]),
      abMissedIds:     saneAb(r[30]),
      // M3: AF is a comma-joined H:MM:SS TIMES column that coerces like the
      // K-AC slots, so it routes through the SLOT sanitizer (which recovers a
      // "12/30/1899 10:23:33" date-render to "10:23:33"), NOT the numeric-ID
      // sanitizer -- same routing as neonbackfill.js / NeonMirror.js. The ID
      // sanitizer here mirrored coerced date-renders verbatim into
      // dqe_history and marked lossless single-time cells #REBUILD.
      abMissedTimes:   saneSlot(r[31]),
      avgAbdWait:      r[32],
      csrAvgAbdWait:   r[33],
      queueSplit:      r[34] == null ? '' : r[34],  // AI -- sub-queue Phase 1
      afterHoursAnswered: (r[35] == null || r[35] === '') ? null : r[35],   // AJ (Batch 3)
      afterHoursTtt:      (r[36] == null || r[36] === '') ? null : r[36]    // AK (Batch 3)
    });
  }
  if (!neonRows.length) return;
  // IMP-5: the re-mirror carries the COMPLETE sheet set for this date --
  // authoritative replace clears phantom Neon rows the sheet no longer has.
  const res = writeDQERowsToNeon(neonRows, { authoritative: true });
  if (res && res.skipped) {
    Logger.log('DQE: dup-guard re-mirror skipped (' + res.skipped
      + ' rows — Neon unreachable) for ' + callDateStr + '.');
  } else {
    Logger.log('DQE: dup-guard re-mirrored ' + neonRows.length
      + ' existing rows to Neon for ' + callDateStr + '.');
  }
}


// ── Sub-queue Phase 1: per-queue split of one agent's day ────────────────────
//
// A DQE row is keyed on (Date, Agent) with NO queue dimension, so an agent on
// two departments' rosters (CSR + Spanish here) shows the SAME all-queue
// figures in both departments' views, and a combined view counts them twice.
// Every queue leg already carries its raw `queueName`; the aggregation simply
// never grouped by it. This produces that grouping as an ADDITIVE column --
// cols A-AH keep their existing all-queue meaning as the rollup.
//
// This CANNOT be backfilled beyond the Call_Legs retention window (~14 days):
// the per-leg queue identity exists nowhere else once those sheets are pruned.
// Every day this does not run is a day that can never be split.
//
// Reconciliation rules -- the split must SUM BACK to the rollup, or Phase 2's
// per-dept slices will silently disagree with the totals above them:
//
//   * LEG-level (rung / missed / answered / missed-times) partitions by each
//     leg's OWN queue. Legs are naturally disjoint, so these sum exactly.
//   * PARENT-level (unique / TTT) attributes each parent call to exactly ONE
//     queue -- the queue of its EARLIEST leg for this agent. A call that rang
//     the same agent through two queues (overflow) would otherwise be counted
//     in both and the split would exceed the rollup. Rare, but silent.
//
// `t`/`n` (talk seconds and the count of parents with talk > 0) are stored
// rather than a precomputed ATT so a consumer can weight across days; ATT for
// a queue is t/n, mirroring the rollup's own denominator.
//
// PURE and side-effect free, so it is unit-testable without a spreadsheet.
// Returns a JSON string; '{}' means "computed, nothing in the work window",
// which is DISTINCT from the empty cell a pre-Phase-1 row carries.
function dqeQueueSplitForAgent_(windowLegs, talkForParent, pstToCSTFn) {
  const byQueue = {};
  const q = function (name) {
    if (!byQueue[name]) byQueue[name] = { u: 0, r: 0, m: 0, a: 0, t: 0, n: 0, mt: [] };
    return byQueue[name];
  };
  // Earliest-first so parent ownership is deterministic. Legs with no start
  // time sort last; they can still own a parent nothing else claims.
  const ordered = windowLegs.slice().sort(function (a, b) {
    const av = (a.startPST === null || a.startPST === undefined) ? Infinity : a.startPST;
    const bv = (b.startPST === null || b.startPST === undefined) ? Infinity : b.startPST;
    return av - bv;
  });

  const parentOwner = {};
  ordered.forEach(function (l) {
    const name = l.queueName || '';
    const e = q(name);
    e.r++;
    if (l.missed) {
      e.m++;
      if (l.startPST !== null && l.startPST !== undefined) e.mt.push(pstToCSTFn(l.startPST));
    }
    if (l.answered) e.a++;
    // REP-4: a literal 'N/A' parent id is truthy and would collapse every such
    // leg into one phantom unique parent, exactly as the rollup excludes it.
    if (l.parentCallId && l.parentCallId !== 'N/A'
        && !(l.parentCallId in parentOwner)) {
      parentOwner[l.parentCallId] = name;
    }
  });

  Object.keys(parentOwner).forEach(function (pid) {
    const e = q(parentOwner[pid]);
    e.u++;
    const t = talkForParent(pid);
    if (t > 0) { e.t += t; e.n++; }
  });

  const out = {};
  Object.keys(byQueue).sort().forEach(function (name) {
    const e = byQueue[name];
    out[name] = { u: e.u, r: e.r, m: e.m, a: e.a,
                  t: Math.round(e.t), n: e.n, mt: e.mt.join(',') };
  });
  return JSON.stringify(out);
}


// ── Main DQE build function ───────────────────────────────────────────────────

// Phase 1b / R46 (date-column normalization): the ONE way to build a Date for
// a date-only cell. setValues converts a Date to a serial in the SPREADSHEET's
// timezone, so the instant has to be midnight THERE. `new Date(y, m-1, d)` is
// midnight in the SCRIPT's timezone -- and with the spreadsheet on
// America/Mexico_City (UTC-6, no DST) and the script on America/Chicago (UTC-5
// in summer) that instant is 23:00 of the PREVIOUS day in the sheet, so every
// reader that resolves the cell in the spreadsheet TZ (the dashboard's
// rowDateIso_, the census, every display-value backfill) keys the row one day
// early. The first live Phase 1 repair shifted 9,516 rows exactly this way
// (2026-09-11). Needs only 'yyyy-MM-dd HH:mm' formatting, no offset token:
// start at UTC midnight, measure what the zone shows, correct by the
// difference, verify -- two steps for a fixed-offset zone, three across a DST
// edge. Returns null (never a guess) for an impossible calendar date or a zone
// that cannot place it; callers leave the cell alone then.
function dateAtSheetMidnight_(tz, yr, mo, da) {
  var want = Date.UTC(yr, mo - 1, da);
  if (isNaN(want)) return null;
  var probe = new Date(want);
  if (probe.getUTCFullYear() !== yr || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== da) return null;
  var t = want;
  for (var k = 0; k < 3; k++) {
    var shown = Utilities.formatDate(new Date(t), tz, 'yyyy-MM-dd HH:mm');
    var m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(shown);
    if (!m) return null;
    var seen = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (seen === want) return new Date(t);
    t += (want - seen);
  }
  return null;
}

function buildDQEHistoricalData(rawSheet, dqeSheet, opts) {
  // Wall-clock start used by the Pipeline Health log entry below.
  const __pipelineStartMs = Date.now();
  // F41-0 (cycle 261): READ-ONLY probe mode. With `opts.splitProbe` (an
  // object) the build runs its normal per-agent pass but skips the duplicate
  // guard, writes NOTHING (no sheet, no Neon, no Pipeline Health, no ledger)
  // and hands back each agent's in-window queue legs and own talk per parent
  // call -- so diagnoseQueueSplitTalk sizes a split-rule change with the
  // build's OWN rules rather than a hand-copied mirror (the drift class
  // CLAUDE.md warns about four times over).
  const splitProbe = (opts && opts.splitProbe && typeof opts.splitProbe === 'object') ? opts.splitProbe : null;

  // ── Helpers ────────────────────────────────────────────────────────────────

  // Roster-driven agent-name canonicalization. The CDR feed sometimes
  // mangles an agent's parenthesized nickname, producing split daily rows
  // for the same person. We treat the roster sheet (DO NOT EDIT! in the
  // same spreadsheet) as the source of canonical names and rewrite any raw
  // name whose paren-NORMALIZED form unambiguously matches a roster entry.
  // TWO feed variants are canonicalized (roster canonical: "Roman (Robin)
  // Paulose"):
  //   - nickname OMITTED entirely  -> "Roman Paulose"       (strip form)
  //   - nickname UN-PARENTHESIZED  -> "Roman Robin Paulose" (flatten form,
  //     the ~90% orphan case) -- previously NOT matched, since stripping the
  //     whole parenthetical left the extra word in place; the flatten key
  //     (drop only the parens, keep the words) closes it.
  //
  // Edge cases:
  //   - Raw name already matches a roster entry exactly  -> no-op.
  //   - Normalized form matches >1 roster entry          -> no-op
  //     (ambiguous; preserve raw rather than guess).
  //   - Raw name not on roster at all                    -> no-op
  //     (new hire not yet rostered; same behavior as before).
  //
  // Soft coupling: this read pulls from a sheet whose schema is owned
  // by the Department Dashboard project (DO NOT EDIT!, agent cells
  // formatted "Name, ext1, ext2"). Keep in mind if changing the
  // roster layout there.
  const ROSTER_CANONICAL = loadRosterCanonicalNames_(rawSheet);

  // PC-1 (broad-scan 2026-10-01): the algorithm moved to the top-level
  // canonicalizeAgentNameWith_ (below) so the per-call capture writers apply
  // the SAME rule -- one canonicalizer, not a fifth hand-mirror of INV-24.
  // This closure keeps its name and behaviour; pipeline-build.test.js pins it.
  function canonicalizeAgentName(rawName) {
    return canonicalizeAgentNameWith_(ROSTER_CANONICAL, rawName);
  }

  function timeToSec(val) {
    if (!val) return 0;
    const str = String(val).trim();
    if (!str || str === '0') return 0;
    const parts = str.split(':');
    if (parts.length < 2) return 0;
    return (parseInt(parts[0]) || 0) * 3600
         + (parseInt(parts[1]) || 0) * 60
         + (parseInt(parts[2]) || 0);
  }

  function displayToTimeSec(str) {
    if (!str) return null;
    const parts = String(str).trim().split(' ');
    if (parts.length < 2) return null;
    const t = parts[1].split(':');
    if (t.length < 2) return null;
    return (parseInt(t[0]) || 0) * 3600
         + (parseInt(t[1]) || 0) * 60
         + (parseInt(t[2]) || 0);
  }

  function displayToDateStr(str) {
    if (!str) return null;
    return String(str).trim().split(' ')[0] || null;
  }

  function displayToDate(str) {
    if (!str) return null;
    const datePart = String(str).trim().split(' ')[0];
    if (!datePart) return null;
    // I2-9 / I-5: accept an ISO-shaped display ("2026-05-19") as a LOCAL date,
    // the same recognition parseDateForNeon (neonWrite.js) applies -- three
    // parsers used to disagree on this one shape (this one returned null, so
    // an ISO-formatted Raw Data START_TIME column refused the whole day).
    const iso = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) {
      const di = new Date(parseInt(iso[1]), parseInt(iso[2]) - 1, parseInt(iso[3]));
      return isNaN(di.getTime()) ? null : di;
    }
    const p = datePart.split('/');
    if (p.length < 3) return null;
    const d = new Date(parseInt(p[2]), parseInt(p[0]) - 1, parseInt(p[1]));
    return isNaN(d.getTime()) ? null : d;
  }

  function pstToCSTStr(pstSec) {
    const cst = pstSec + DQE_PST_TO_CST;
    const h   = Math.floor(cst / 3600) % 24;
    const m   = Math.floor((cst % 3600) / 60);
    const s   = cst % 60;
    return h + ':' + String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
  }

  function secToHMS(sec) {
    const s   = Math.max(0, Math.round(sec));
    const h   = Math.floor(s / 3600);
    const m   = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    return h + ':' + String(m).padStart(2,'0') + ':' + String(rem).padStart(2,'0');
  }

  // M2: on the FORCE re-import path the caller has ALREADY DELETED the
  // expected date's DQE rows before calling this build (it passes opts.force
  // alongside opts.expectedDate). IMP-7 closed the date-MISMATCH door by
  // throwing; but the SIBLING early-returns below (empty Raw Data, no parseable
  // dates, zero output rows) still returned silently -- leaving that date GONE
  // under a `processIntegratedHistory:DQE success rows:0` with no email. Mirror
  // IMP-7 on those doors, but ONLY on a force build: THROW so the caller's catch
  // logs a `:DQE` failure row + emails (daily) / logs `bulkBackfill:DQE` failure
  // (bulk). A NON-force build that produces no rows (a light day of only
  // excluded-agent / out-of-window activity, or empty Raw Data on a new date)
  // is a LEGITIMATE rows:0 outcome (F5) -- nothing was pre-deleted, so it keeps
  // the silent return. The dup-guard's own early return (date already in
  // history) is a separate path and is untouched here.
  function refuseIfForce_(reason) {
    if (!(opts && opts.expectedDate && opts.force)) return;   // only a force build (rows pre-deleted) risks silent loss
    const exp = opts.expectedDate;
    const expLabel = (exp && typeof exp.toDateString === 'function' && !isNaN(exp.getTime()))
      ? exp.toDateString() : String(exp);
    try {
      logPipelineHealth_(dqeSheet.getParent(), {
        step:       'buildDQE',
        status:     'failure',
        rows:       0,
        durationMs: Date.now() - __pipelineStartMs,
        notes:      'force build produced no rows for expected=' + expLabel + ': ' + reason
                  + ' -- the expected date\'s DQE rows were already cleared',
      });
    } catch (pipelineLogErr) {
      Logger.log('buildDQE: pipeline-health log failed (non-fatal): %s', pipelineLogErr);
    }
    throw new Error('DQE build refused: ' + reason + ' (expected ' + expLabel
      + '). A force re-import already cleared that date\'s DQE rows and this build '
      + 'produced none -- no rows written. Fix Raw Data for that date and force '
      + 're-import to rebuild it.');
  }


  // ── Read raw data ──────────────────────────────────────────────────────────

  const lastRow = rawSheet.getLastRow();
  if (lastRow < 2) { Logger.log('DQE: Raw Data is empty.'); refuseIfForce_('Raw Data is empty'); return; }

  let data     = rawSheet.getRange(2, 1, lastRow - 1, 26).getDisplayValues();
  let timeVals = rawSheet.getRange(2, 7, lastRow - 1, 2).getDisplayValues();


  // ── Detect call date ───────────────────────────────────────────────────────
  // P-7 (broad-scan 2026-09-17): when the caller says which date it expects,
  // the build's date is the FIRST row on THAT day, not the first parseable
  // row -- a D-1 carry-over leg sorts first chronologically, so the old
  // first-row rule resolved the whole grid to D-1 and the F2 guard refused a
  // grid that was 99% correct. A grid with NO row on the expected day still
  // refuses below (the F2 protection for a wholly wrong-day grid is kept).

  let callDateStr = null;
  let callDateObj = null;
  const expDay = (opts && opts.expectedDate && typeof opts.expectedDate.toDateString === 'function'
                  && !isNaN(opts.expectedDate.getTime())) ? opts.expectedDate.toDateString() : null;
  let firstSeenStr = null, firstSeenObj = null;   // the first parseable row, for the refusal message

  for (let i = 0; i < data.length; i++) {
    const val = data[i][DQE_C.START_TIME];
    if (val && val.trim()) {
      let str = displayToDateStr(val);
      const obj = displayToDate(val);
      if (!obj) continue;
      // I2-9: an ISO-shaped START_TIME parses now (displayToDate), but col B
      // must never RECEIVE ISO text -- that is the exact cell shape the
      // number-coercion / one-day-early traps grow from. Canonicalize the
      // written string to the M/D/YYYY display every other row carries.
      if (/^\d{4}-\d{2}-\d{2}$/.test(str || '')) {
        str = (obj.getMonth() + 1) + '/' + obj.getDate() + '/' + obj.getFullYear();
      }
      if (!firstSeenObj) { firstSeenStr = str; firstSeenObj = obj; }
      if (expDay && obj.toDateString() !== expDay) continue;   // P-7: a stray day, keep looking
      callDateStr = str;
      callDateObj = obj;
      break;
    }
  }
  if (!callDateObj && firstSeenObj) {
    // No row on the expected day: fall through to the F2 refusal with the
    // grid's actual (first) date in the message.
    callDateStr = firstSeenStr;
    callDateObj = firstSeenObj;
  }

  if (!callDateObj || !callDateStr) {
    Logger.log('DQE: No valid dates found in Raw Data.');
    refuseIfForce_('no valid dates found in Raw Data');
    return;
  }

  // F2: refuse to write when the build's detected date disagrees with the
  // date the caller expected. The force re-import deletes DQE rows for the
  // IMPORTER's date (the source sheet name, via deleteHistoricalRowsForDate
  // matching col B by toDateString); this build independently re-derives its
  // date from Raw Data's first valid START_TIME. If a stray carry-over leg
  // makes them disagree, writing would stamp rows under a DIFFERENT day than
  // was just cleared -- leaving the intended day's old rows un-deleted AND a
  // mis-dated duplicate set (the dup-guard below keys off THIS build's date,
  // so it can't catch it). opts.expectedDate is a Date; we compare calendar
  // day via toDateString (same basis the deletion uses). Callers that derive
  // their own date -- the standalone runDailyDQEBuild_ / testDQEBuild trigger
  // -- omit opts.expectedDate, so their behavior is unchanged.
  if (opts && opts.expectedDate) {
    const exp = opts.expectedDate;
    const expDayOk = exp && typeof exp.toDateString === 'function'
                  && !isNaN(exp.getTime());
    if (!expDayOk || exp.toDateString() !== callDateObj.toDateString()) {
      const expLabel = expDayOk ? exp.toDateString() : String(exp);
      Logger.log('DQE: expected date ' + expLabel + ' but Raw Data resolves to '
        + callDateStr + ' -- refusing to write (avoids a mis-dated/duplicate set).');
      try {
        if (!splitProbe) logPipelineHealth_(dqeSheet.getParent(), {
          step:       'buildDQE',
          status:     'failure',
          rows:       0,
          durationMs: Date.now() - __pipelineStartMs,
          notes:      'date mismatch: expected=' + expLabel + ' rawData=' + callDateStr
                    + ' -- build skipped, no rows written',
        });
      } catch (pipelineLogErr) {
        Logger.log('buildDQE: pipeline-health log failed (non-fatal): %s', pipelineLogErr);
      }
      // IMP-7: THROW rather than silently return. On the force re-import
      // path the caller has ALREADY DELETED the expected date's DQE rows,
      // so a silent refusal leaves that date's data GONE while the daily
      // block logs `processIntegratedHistory:DQE` success rows:0 and no
      // email fires (notifyDqeBuildFailure_ requires a throw). Throwing
      // routes the refusal into each caller's existing failure plumbing:
      // daily -> `:DQE` failure row + notifyDqeBuildFailure_ email;
      // bulk -> `bulkBackfill:DQE` failure row, loop continues (no
      // per-date email, by design). The standalone cdr-report trigger
      // omits expectedDate and never reaches this branch.
      throw new Error('DQE build refused: expected ' + expLabel + ' but Raw Data resolves to '
        + callDateStr + ' -- no rows written. If this was a force re-import, the expected '
        + 'date\'s DQE rows were already cleared: fix Raw Data (stray carry-over leg?) and '
        + 'force re-import that date to rebuild it.');
    }
  }


  // ── P-7: drop STRAY legs (another calendar day) ────────────────────────────
  // The build never date-filtered its legs: a D-1 carry-over leg entered the
  // parent tree and -- when its parent was abandoned -- cols AD/AE/AF, where
  // the Missed report counted it in the headline abandoned-call count while
  // nothing could render it (no K..AC twin). Every downstream pass now sees
  // only legs on the build's date; strays are logged, never written. `data`
  // and `timeVals` are parallel (row i <-> row i), so they are filtered in
  // lockstep.
  {
    const keepIdx = [];
    const strayByDay = {};
    let strayCount = 0;
    for (let i = 0; i < data.length; i++) {
      const v = data[i][DQE_C.START_TIME];
      if (v && String(v).trim()) {
        const d = displayToDate(v);
        if (d && d.toDateString() !== callDateObj.toDateString()) {
          strayCount++;
          const k = displayToDateStr(v) || '?';
          strayByDay[k] = (strayByDay[k] || 0) + 1;
          continue;
        }
      }
      keepIdx.push(i);
    }
    if (strayCount) {
      data = keepIdx.map(function (i) { return data[i]; });
      timeVals = keepIdx.map(function (i) { return timeVals[i]; });
      Logger.log('DQE (P-7): dropped ' + strayCount + ' stray leg(s) not on ' + callDateStr + ': '
        + Object.keys(strayByDay).map(function (k) { return k + '=' + strayByDay[k]; }).join(', ')
        + ' -- a carry-over from an adjacent day; not written.');
    }
  }


  // ── Duplicate guard ────────────────────────────────────────────────────────

  const dqeLastRow = splitProbe ? 0 : dqeSheet.getLastRow();   // F41-0: a probe re-reads a built date
  if (dqeLastRow > 1) {
    const existing = dqeSheet
      .getRange(2, 2, dqeLastRow - 1, 1)
      .getDisplayValues().flat();
    const matchedOffsets = [];   // 0-based offsets into the data region (sheet row 2 + offset)
    for (let i = 0; i < existing.length; i++) {
      const val = existing[i];
      if (!val || !val.trim()) continue;
      const d = displayToDate(val);
      if (d && d.getTime() === callDateObj.getTime()) matchedOffsets.push(i);
    }
    if (matchedOffsets.length) {
      Logger.log('DQE: Data for ' + callDateStr + ' already exists. Skipping rebuild.');
      // F2: the date is already in the SHEET, but a prior run's Neon mirror
      // may have failed (Neon unreachable that day) -- in which case the
      // dup-guard would otherwise leave dqe_history permanently stale, since
      // a non-force re-import bails here before the mirror runs. Re-mirror the
      // existing sheet rows so a transient outage self-heals on the next
      // import of the same date. Best-effort + idempotent (writeDQERowsToNeon
      // upserts ON CONFLICT); skipped on the bulk path (opts.skipNeon defers
      // the mirror to backfillDQEHistoryUpsert()).
      if (!(opts && opts.skipNeon)) {
        try { remirrorExistingDqeDate_(dqeSheet, matchedOffsets, callDateStr); }
        catch (e) {
          Logger.log('DQE: dup-guard re-mirror failed (best-effort): '
            + (e && e.message ? e.message : e));
        }
      }
      return;
    }
  }


  // ── Pass 1: Build parentMap ────────────────────────────────────────────────
  // Each parent leg captures calleeName (col L) so Pass 3 can look up the
  // specific leg where THIS agent talked, instead of taking the max across
  // all legs (which incorrectly attributed other agents' talk time).

  const parentMap = {};

  for (let i = 0; i < data.length; i++) {
    const row      = data[i];
    const parentId = String(row[DQE_C.PARENT_CALL]).trim();
    if (parentId !== 'N/A' && parentId !== '') continue;

    const callId      = String(row[DQE_C.CALL_ID]).trim();
    const legId       = parseInt(row[DQE_C.LEG_ID]) || 0;
    const abandoned   = String(row[DQE_C.ABANDONED]).trim() === 'Abandoned';
    const calleeName  = canonicalizeAgentName(String(row[DQE_C.CALLEE_NAME]).trim());
    // TT-1 (broad-scan 2026-11-24): the S2C-1 shape -- on some answered queue
    // calls the agent's only talk leg is their OWN Outgoing leg: CALLEE is the
    // customer's number, the agent is on the CALLER side. Kept so the talk
    // lookup below can fall back to it (the inbound capture's icAnswerLegAgent_
    // rule). An external number is >= 10 digits.
    const callerName  = canonicalizeAgentName(String(row[DQE_C.CALLER_NAME]).trim());
    const calleeExternal = String(row[DQE_C.CALLEE]).replace(/\D/g, '').length >= 10;
    const callerExternal = String(row[DQE_C.CALLER]).replace(/\D/g, '').length >= 10;

    const talkSec = timeToSec(timeVals[i] ? timeVals[i][0] : '');
    const callSec = timeToSec(timeVals[i] ? timeVals[i][1] : '');
    const startPST = displayToTimeSec(row[DQE_C.START_TIME]);

    if (!parentMap[callId]) {
      parentMap[callId] = { legs: [], waitSec: 0, talkSec: 0, abandoned: false };
    }
    // Store the per-leg `abandoned` flag too. IVR-routed calls have
    // the actual abandoned event on leg 3+ (after menu navigation),
    // not leg 0 -- so we need to know which leg was abandoned, not
    // just whether ANY leg of the parent was. See finalization
    // below for how this drives waitSec. Also store startPST so we
    // can timestamp queue-only abandoned events (no agent rang).
    parentMap[callId].legs.push({ legId, talkSec, callSec, calleeName, callerName,
                                  calleeExternal, callerExternal, abandoned, startPST });
    if (abandoned) parentMap[callId].abandoned = true;
  }

  for (const entry of Object.values(parentMap)) {
    if (!entry.legs.length) continue;
    entry.legs.sort((a, b) => a.legId - b.legId);
    // waitSec semantics: the wait time of the *abandoned event*, not
    // necessarily leg 0. For IVR-routed calls, leg 0 is the menu
    // interaction (typically <15s) while the queue-ring leg that
    // actually got abandoned is leg 3+ (with the real hold duration).
    // Single-leg / non-routed cases: legs.find returns leg 0 = same
    // as before; no behavior change for that shape.
    const abandonedLeg = entry.legs.find(function (l) { return l.abandoned; });
    entry.waitSec = abandonedLeg ? abandonedLeg.callSec : entry.legs[0].callSec;
  }

  const abandonedParentIds = new Set(
    Object.entries(parentMap)
      .filter(([, e]) => e.abandoned && e.waitSec > 60)
      .map(([id]) => id)
  );


  // ── Pass 2: Index queue legs ───────────────────────────────────────────────
  // Note: queue legs themselves don't carry talk-time duration (col G = 0).
  // The agent's actual conversation duration lives on a separate parent-level
  // leg where col L = agent name — captured in Pass 1's parentMap. Pass 3
  // looks up the right talk time by matching agent name on parent legs.

  // F9: count queue legs whose START_TIME is present but UNPARSEABLE (a CDR
  // timestamp-format drift). Such legs get startPST=null and are silently
  // dropped from windowLegs -- i.e. from the in-window Rung/Missed/Answered +
  // slot counts -- with no prior signal. Surfaced in the final buildDQE
  // Pipeline Health note so a format drift is visible, not silent shrinkage.
  let unparsedStartCount = 0;
  const queueLegs = [];

  // R18e (the Field Ops Power incident, 2026-06-17): EXTENSION -> QUEUE-NAME
  // map, built from the same day's queue-callee legs (CALLEE is the queue's
  // digit extension, CALLEE_NAME its A_Q_* name -- e.g. 344 ->
  // A_Q_FieldOps_Power). Normally unused: agent-ring legs carry the queue
  // name in the Caller-ID column (col W, "A_Q_Manual_Mobility,304") and the
  // regex below matches it. But a queue whose provider-side config stops
  // prepending its name stamps only the originating extension there ("354"),
  // and every one of its agent legs then failed recognition SILENTLY -- two
  // departments lost two months of per-agent history while QCD (different
  // source) kept flowing. The queue identity survives in the leg itself:
  // CALLER still reads "CallQueue (344)", and this map resolves 344 back to
  // the name. Col W still WINS when it matches, so recognized queues are
  // byte-identical to before; the fallback fires only where the old code
  // dropped the leg. Pinned (incl. the incident's real sample rows) by
  // tests/unit/pipeline-build.test.js.
  const queueNameByExt = {};
  for (let i = 0; i < data.length; i++) {
    const calleeExt  = String(data[i][DQE_C.CALLEE]).trim();
    const calleeName = String(data[i][DQE_C.CALLEE_NAME]).trim();
    if (!/^\d+$/.test(calleeExt)) continue;
    if (!/^(A_Q_[\w&]+|Backup CSR)$/.test(calleeName)) continue;
    queueNameByExt[calleeExt] = calleeName;
  }

  for (let i = 0; i < data.length; i++) {
    const row         = data[i];
    const callerIdRaw = String(row[DQE_C.CALLER_ID]).trim();
    // IMP-8: `[\w&]+` keeps `&`-bearing names whole (A_Q_Eligibility_MM&R
    // no longer truncates to ..._MM), and the leading (?:^|[^\w&]) boundary
    // stops a longer token like UDC_A_Q_Main substring-matching as a
    // phantom A_Q_Main (such tokens now simply don't match -- sentinel
    // consumers require names STARTING with A_Q_, so capturing the full
    // prefixed token would break INV-23 sentinel detection downstream).
    const qnMatch     = callerIdRaw.match(/(?:^|[^\w&])(A_Q_[\w&]+|Backup CSR)/);
    // R18e: when col W carries no queue token, fall back to the CALLER field's
    // own queue extension -- "CallQueue (344)" -- resolved through the map
    // above. Both conditions must hold (a CallQueue caller AND an ext that
    // named a queue elsewhere today), so a leg the old code was RIGHT to skip
    // is still skipped; only the mislabeled-queue shape is recovered.
    let queueName = qnMatch ? qnMatch[1] : null;
    if (!queueName) {
      const cqMatch = String(row[DQE_C.CALLER]).trim().match(/^CallQueue\s*\((\d+)\)$/i);
      if (cqMatch) queueName = queueNameByExt[cqMatch[1]] || null;
    }
    if (!queueName) continue;

    const calleeK = String(row[DQE_C.CALLEE]).trim();
    if (/^CallForking/i.test(calleeK)) continue;

    const agentName = canonicalizeAgentName(String(row[DQE_C.CALLEE_NAME]).trim());
    if (!agentName || agentName === 'N/A') continue;
    if (DQE_EXCLUDED_AGENTS.indexOf(agentName) !== -1) continue;

    const caller   = String(row[DQE_C.CALLER]).trim();
    let queueExt   = null;
    const parenMatch = caller.match(/^CallQueue\s*\((\d+)\)$/i);
    if (parenMatch) {
      queueExt = parenMatch[1];
    } else if (/^\d+$/.test(caller)) {
      queueExt = caller;
    }

    const parentCallId = String(row[DQE_C.PARENT_CALL]).trim();
    const callId       = String(row[DQE_C.CALL_ID]).trim();
    const missed       = String(row[DQE_C.MISSED]).trim()   === 'Missed';
    const answered     = String(row[DQE_C.ANSWERED]).trim() === 'Answered';
    const startRaw     = row[DQE_C.START_TIME];
    const startPST     = displayToTimeSec(startRaw);
    if (startPST === null && startRaw && String(startRaw).trim()) unparsedStartCount++;  // F9

    queueLegs.push({
      agentName, queueExt, queueName,
      parentCallId, callId,
      missed, answered,
      startPST
    });
  }


  // ── Pass 3: Aggregate per agent ────────────────────────────────────────────

  const agentNames = Array.from(new Set(queueLegs.map(l => l.agentName)));

  const monthNames = ['January','February','March','April','May','June',
                      'July','August','September','October','November','December'];
  const monthYr = monthNames[callDateObj.getMonth()] + ' ' + callDateObj.getFullYear();

  const allAbanWaits = Array.from(abandonedParentIds)
    .map(id => parentMap[id] ? parentMap[id].waitSec : 0)
    .filter(w => w > 0);
  const avgAbanWaitSec = allAbanWaits.length
    ? allAbanWaits.reduce((a,b) => a+b, 0) / allAbanWaits.length : 0;

  const csrAbanIds = new Set();
  for (const leg of queueLegs) {
    if (leg.queueName && DQE_CSR_QUEUES.indexOf(leg.queueName) !== -1
        && abandonedParentIds.has(leg.parentCallId)) {
      csrAbanIds.add(leg.parentCallId);
    }
  }
  // REP-3 (owner ruling): ALSO include NO-RING abandons that hit a CSR
  // queue. Callers who hung up before any agent rang have no queueLegs
  // entry, so the rung-leg scan above missed them -- while the dept-wide
  // avgAbanWaitSec DOES include them. Since no-ring abandons are
  // statistically the longest waits, the CSR Avg Abd Wait read LOW.
  // Attribution mirrors the Pass-4 queue-sentinel producer: a parent leg
  // whose calleeName carries a CSR queue identifier. Rows built before
  // this change keep the old (rung-only) semantics until rebuilt.
  abandonedParentIds.forEach(function (parentId) {
    if (csrAbanIds.has(parentId)) return;
    const parent = parentMap[parentId];
    if (!parent || !parent.legs) return;
    for (const l of parent.legs) {
      const m = String(l.calleeName || '').match(/(?:^|[^\w&])(A_Q_[\w&]+|Backup CSR)/);
      if (m && DQE_CSR_QUEUES.indexOf(m[1]) !== -1) { csrAbanIds.add(parentId); break; }
    }
  });
  const csrAbanWaits = Array.from(csrAbanIds)
    .map(id => parentMap[id] ? parentMap[id].waitSec : 0)
    .filter(w => w > 0);
  const csrAvgAbanWaitSec = csrAbanWaits.length
    ? csrAbanWaits.reduce((a,b) => a+b, 0) / csrAbanWaits.length : 0;

  const outputRows = [];

  for (const agentName of agentNames) {
    const legs = queueLegs.filter(l => l.agentName === agentName);

    const queueExts = Array.from(new Set(legs.map(l => l.queueExt).filter(Boolean)));

    // R49: the FLOOR is per queue (dqeWindowStartForQueue_), the ceiling is
    // not. An agent on both a CSR-family queue and another one gets the early
    // half hour only for the CSR-family legs, which is the whole reason this
    // is not a per-dept rule.
    const windowLegs = legs.filter(l =>
      l.startPST !== null
      && l.startPST >= dqeWindowStartForQueue_(l.queueName)
      && l.startPST < DQE_WINDOW_END
    );
    // Batch 3: the after-hours legs are DISJOINT from windowLegs (half-open on
    // both sides), so nothing here can move an in-window figure.
    const afterHoursLegs = legs.filter(l =>
      l.startPST !== null && l.startPST >= DQE_WINDOW_END && l.startPST < DQE_AFTER_HOURS_END
    );

    // REP-4: exclude a literal 'N/A' parent id -- truthy, so it would
    // collapse all such legs into one phantom unique parent (Pass 1's own
    // parentMap applies the same exclusion).
    const uniqueParentCalls = new Set(windowLegs.map(l => l.parentCallId).filter(id => id && id !== 'N/A'));

    const totalRung     = windowLegs.length;
    const totalMissed   = windowLegs.filter(l => l.missed).length;
    const totalAnswered = windowLegs.filter(l => l.answered).length;

    // TTT/ATT computation — fixes three bugs from the prior implementation:
    //   - Bug 1: iterated `legs` (all-day) instead of `windowLegs`
    //   - Bug 2: ATT denominator was unique answered parents across all hours
    //   - Bug 3: used parent.talkSec (max across all legs of all agents on
    //            the parent) instead of the agent's own leg's talk time
    //
    // The agent's actual conversation duration lives on a parent-level leg
    // where col L matches the agent's name. We look that up for each parent
    // call this agent had an answered queue leg on within the window.

    function findAgentTalkOnParent(parentCallId, agent) {
      const parent = parentMap[parentCallId];
      if (!parent) return 0;
      // If an agent has multiple parent legs on the same call, take the
      // longest (handles rare transfer-back or re-pickup scenarios).
      let maxTalk = 0;
      for (const leg of parent.legs) {
        if (leg.calleeName === agent && leg.talkSec > maxTalk) {
          maxTalk = leg.talkSec;
        }
      }
      if (maxTalk > 0) return maxTalk;
      // TT-1: FALLBACK ONLY -- reached only where the callee rule found no
      // talk, so no figure that was non-zero before can move. The S2C-1 shape:
      // the agent's own Outgoing leg (an internal CALLER named as the agent,
      // an external CALLEE) carries the conversation. Mirrored in
      // cdr-report/DQEdrilldown.js; pinned by pipeline-build.test.js and
      // dqe-drilldown-parity.test.js.
      for (const leg of parent.legs) {
        if (leg.calleeExternal && !leg.callerExternal && leg.callerName === agent
            && leg.talkSec > maxTalk) {
          maxTalk = leg.talkSec;
        }
      }
      return maxTalk;
    }

    // One attribution rule for any leg list: the agent's OWN talk on each
    // parent (INV-08), the max across that agent's legs on the parent, once
    // per parent. Batch 3 runs it over the after-hours legs too, so the two
    // windows can never drift in how they count a conversation.
    function talkForLegs(legList) {
      const perParent = {};
      for (const leg of legList) {
        if (!leg.parentCallId || !leg.answered) continue;
        const t = findAgentTalkOnParent(leg.parentCallId, agentName);
        if (t > (perParent[leg.parentCallId] || 0)) perParent[leg.parentCallId] = t;
      }
      let total = 0;
      const times = [];
      for (const pid in perParent) {
        const t = perParent[pid];
        if (t > 0) { total += t; times.push(t); }
      }
      return { tttSec: total, talkTimes: times, perParent: perParent };
    }
    const talk = talkForLegs(windowLegs);
    const tttSec = talk.tttSec;
    const talkTimes = talk.talkTimes;
    // The per-parent own-talk map feeds the Phase 1 queue split below (its
    // parent-level talk figure). Keep it bound here: the split call sits in a
    // try/catch that would turn a missing binding into a silently blank AI.
    const agentTalkPerParent = talk.perParent;
    if (splitProbe) {
      (splitProbe.agents || (splitProbe.agents = [])).push({
        agent: agentName,
        legs: windowLegs.map(function (l) {
          return { queueName: l.queueName || '', parentCallId: l.parentCallId, answered: !!l.answered,
                   missed: !!l.missed, startPST: l.startPST };
        }),
        talk: Object.assign({}, agentTalkPerParent),
      });
    }
    const attSec = talkTimes.length
      ? talkTimes.reduce((a, b) => a + b, 0) / talkTimes.length : 0;
    // Batch 3: after-hours answered count + talk seconds (an INTEGER, not
    // H:MM:SS -- no reader exists yet, and integer seconds sidestep the INV-02
    // duration-cell trap entirely).
    const afterHoursAnswered = afterHoursLegs.filter(l => l.answered).length;
    const afterHoursTttSec   = talkForLegs(afterHoursLegs).tttSec;

    // Sub-queue Phase 1. Computed from data already in hand, and wrapped so a
    // defect here can NEVER cost a day of DQE history: on a throw the column
    // goes out empty (indistinguishable from a pre-Phase-1 row, which readers
    // must already handle) and cols A-AH are untouched. Additive by
    // construction -- nothing above this line reads queueSplitJson.
    let queueSplitJson = '';
    try {
      queueSplitJson = dqeQueueSplitForAgent_(
        windowLegs,
        function (pid) { return agentTalkPerParent[pid] || 0; },
        pstToCSTStr);
    } catch (splitErr) {
      Logger.log('DQE: queue split failed for ' + agentName + ' on ' + callDateStr
                 + ' (row still written, split column blank): ' + splitErr);
    }

    const slotValues = DQE_TIME_SLOTS.map(slot => {
      const hits = windowLegs.filter(l =>
        l.missed && l.startPST !== null && l.startPST >= slot.start && l.startPST < slot.end
      );
      return hits.length ? hits.map(l => pstToCSTStr(l.startPST)).join(',') : '';
    });

    const agentParentIds    = new Set(legs.map(l => l.parentCallId).filter(id => id && id !== 'N/A'));   // REP-4
    const agentAbandonedIds = Array.from(agentParentIds).filter(id => abandonedParentIds.has(id));
    // AD/AE/AF are consumed POSITIONALLY by the dashboard's Missed Calls
    // report: AF[i] is the i-th abandoned missed-ring time and AD[i] is
    // its parent call id -- the {time -> parent} pairing behind each 🚨
    // timestamp's "↳ path" journey drill. Build all three columns from
    // the SAME chronologically-sorted missed-leg list so the pairing is
    // exact: one AD/AE/AF entry per missed leg on an abandoned parent
    // (a parent that re-rang this agent appears once per ring -- the
    // read side dedups ids for its unique-abandoned counts). Legs with
    // an unparseable start time can't render a timestamp, so they're
    // excluded from the paired section. Abandoned parents the agent
    // touched WITHOUT a pairable missed leg (answered/unflagged leg, or
    // unparseable time) are APPENDED to AD after the paired section --
    // no AE/AF partner -- so the dept-wide unique-abandoned counts
    // (which read AD as a set) keep the exact same id set as before.
    const abanMissedLegs = legs
      .filter(l =>
        l.missed && l.parentCallId && abandonedParentIds.has(l.parentCallId)
        && l.startPST !== null
      )
      .sort((a, b) => a.startPST - b.startPST);

    const pairedParentIds   = abanMissedLegs.map(l => l.parentCallId);
    const pairedParentSet   = new Set(pairedParentIds);
    const unpairedParentIds = agentAbandonedIds.filter(id => !pairedParentSet.has(id));

    const abanParentStr   = pairedParentIds.concat(unpairedParentIds).join(',');
    const abanMissedIds   = abanMissedLegs.map(l => l.callId).join(',');
    const abanMissedTimes = abanMissedLegs.map(l => pstToCSTStr(l.startPST)).join(',');

    outputRows.push([
      monthYr,                                  // A  Month Year
      callDateStr,                              // B  Date
      agentName,                                // C  Agent Name
      queueExts.join(','),                      // D  Queue Extensions
      uniqueParentCalls.size,                   // E  Total Unique
      totalRung,                                // F  Total Rung
      totalMissed,                              // G  Total Missed
      totalAnswered,                            // H  Total Answered
      secToHMS(tttSec),                         // I  TTT
      secToHMS(Math.round(attSec)),             // J  ATT
      ...slotValues,                            // K-AC (19 cols)
      abanParentStr,                            // AD Abandoned Parent IDs
      abanMissedIds,                            // AE Abandoned Missed Leg IDs
      abanMissedTimes,                          // AF Abandoned Missed Leg Times
      secToHMS(Math.round(avgAbanWaitSec)),     // AG Avg Abd Wait Time
      secToHMS(Math.round(csrAvgAbanWaitSec)),  // AH CSR Avg Abd Wait Time
      queueSplitJson,                           // AI Queue Split (Phase 1)
      afterHoursAnswered,                       // AJ After-hours answered (Batch 3; 3:00-3:30 PM PST legs)
      afterHoursTttSec                          // AK After-hours TTT, integer SECONDS (Batch 3)
    ]);
  }


  // ── Pass 4: Queue-only abandoned sentinel rows ─────────────────────────────
  // An abandoned call can hit a queue without ringing any agent (all agents
  // busy). These events have no agent row, so they're invisible to the
  // dashboard via the per-agent path. We emit ONE sentinel row per queue
  // per day with:
  //   - Col C (Agent Name)   = the queue name itself ("A_Q_CSR", "Backup CSR")
  //   - Col D (Queue Exts)   = the queue's extensions (so dept-by-extension
  //                            filtering in the dashboard still works)
  //   - Cols K-AC            = the no-ring abandoned timestamps bucketed
  //                            into 30-min slots (CST), same shape as agent
  //                            rows so the Missed Calls Report reads them
  //                            with the same code path
  //   - Col AD               = the no-ring parent call IDs (drives unique-
  //                            call counts in the dashboard's summary)
  //   - Col AF               = same timestamps as K-AC flattened (all of
  //                            them are abandoned by definition, so the
  //                            existing abandoned-cross-reference logic
  //                            in the dashboard naturally flags them)
  //   - Cols E-J / AG-AH     = 0 / "0:00:00" (these are queue-level, not
  //                            agent-level)
  //
  // Sentinel rows are filtered out by the main dashboard's per-agent table
  // (Data.gs) and by the whyNoMatches diagnostic (Diagnostics.gs) via an
  // agent-name regex; only the Missed Calls Report consumes them as queue-
  // only entries.

  function buildQueueNameToExts_() {
    const map = {};

    // Primary: today's queue legs already give us queue-name -> extension
    // pairs we actually observed in raw data.
    queueLegs.forEach(function (leg) {
      if (leg.queueName && leg.queueExt) {
        if (!map[leg.queueName]) map[leg.queueName] = {};
        map[leg.queueName][leg.queueExt] = true;
      }
    });

    // Fallback: read DO NOT EDIT! sheet's left block (cols A-B) so we have
    // extension info even for queues with zero agent rings today.
    try {
      const ss = dqeSheet.getParent();
      const lookup = ss.getSheetByName('DO NOT EDIT!');
      if (lookup) {
        const lastRow = lookup.getLastRow();
        if (lastRow >= 2) {
          const rows = lookup.getRange(2, 1, lastRow - 1, 2).getValues();
          rows.forEach(function (r) {
            const qn  = String(r[0]).trim();
            const exs = String(r[1]).trim();
            if (!qn || !exs) return;
            if (!map[qn]) map[qn] = {};
            exs.split(',').forEach(function (e) {
              const t = e.trim();
              if (t) map[qn][t] = true;
            });
          });
        }
      }
    } catch (e) {
      Logger.log('DQE: queue->ext lookup from DO NOT EDIT! failed: ' + e.message);
    }

    const out = {};
    for (const qn in map) {
      out[qn] = Object.keys(map[qn]).sort();
    }
    return out;
  }

  const queueNameToExts = buildQueueNameToExts_();

  // queueName -> { parentIds: Set, events: [{ startPST, callSec }] }
  const queueOnlyByQueue = {};

  abandonedParentIds.forEach(function (parentId) {
    const parent = parentMap[parentId];
    if (!parent || !parent.legs.length) return;

    // Which queue(s) did this parent hit? Collected from parent legs
    // whose calleeName contains a queue identifier (A_Q_* or
    // "Backup CSR"). The regex is intentionally NOT anchored so we
    // match even when the calleeName has surrounding text (display
    // names, domain suffixes, etc.) -- same shape as Pass 2's
    // queue-name detection on caller_id (incl. the IMP-8 `&` +
    // token-boundary handling; see the Pass-2 comment).
    const queueNamesHit = {};   // queueName -> the parent leg that hit it
    parent.legs.forEach(function (l) {
      const m = String(l.calleeName || '').match(/(?:^|[^\w&])(A_Q_[\w&]+|Backup CSR)/);
      if (!m) return;
      const name = m[1];
      // Keep the FIRST leg that hit this queue (lowest legId, since
      // parent.legs was sorted in the Pass 1 finalization step).
      if (!queueNamesHit[name]) queueNamesHit[name] = l;
    });
    if (!Object.keys(queueNamesHit).length) return;

    // For each queue hit by this parent, did any agent leg ring it?
    // queueLegs is the agent-ring list (one entry per ring event).
    const ringedQueues = {};
    queueLegs.forEach(function (l) {
      if (l.parentCallId === parentId && l.queueName) {
        ringedQueues[l.queueName] = true;
      }
    });

    Object.keys(queueNamesHit).forEach(function (queueName) {
      if (ringedQueues[queueName]) return;  // already covered by per-agent rows

      // Use the timestamp + wait of the parent leg that hit THIS
      // queue, not the abandoned leg. A multi-queue call (CSR ->
      // Backup CSR) needs each queue's sentinel timestamped at its
      // own ring time so chart placement is correct.
      const queueLeg = queueNamesHit[queueName];
      if (queueLeg.startPST == null) return;

      if (!queueOnlyByQueue[queueName]) {
        queueOnlyByQueue[queueName] = { parentIds: [], events: [] };
      }
      queueOnlyByQueue[queueName].parentIds.push(parentId);
      queueOnlyByQueue[queueName].events.push({
        startPST: queueLeg.startPST,
        callSec:  queueLeg.callSec
      });
    });
  });

  Object.keys(queueOnlyByQueue).sort().forEach(function (queueName) {
    const data = queueOnlyByQueue[queueName];
    if (!data.events.length) return;

    const exts = queueNameToExts[queueName] || [];

    const slotValues = DQE_TIME_SLOTS.map(function (slot) {
      const hits = data.events.filter(function (e) {
        return e.startPST !== null && e.startPST >= slot.start && e.startPST < slot.end;
      });
      return hits.length ? hits.map(function (e) { return pstToCSTStr(e.startPST); }).join(',') : '';
    });

    const allTimesCST = data.events
      .filter(function (e) { return e.startPST !== null; })
      .map(function (e) { return pstToCSTStr(e.startPST); })
      .join(',');

    outputRows.push([
      monthYr,                                  // A  Month Year
      callDateStr,                              // B  Date
      queueName,                                // C  Agent Name (queue sentinel)
      exts.join(','),                           // D  Queue Extensions
      0,                                        // E  Total Unique
      0,                                        // F  Total Rung
      0,                                        // G  Total Missed
      0,                                        // H  Total Answered
      '0:00:00',                                // I  TTT
      '0:00:00',                                // J  ATT
      ...slotValues,                            // K-AC (19 cols)
      data.parentIds.join(','),                 // AD Abandoned Parent IDs
      '',                                       // AE Abandoned Missed Leg IDs (n/a for queue-only)
      allTimesCST,                              // AF Abandoned Missed Leg Times
      '0:00:00',                                // AG Avg Abd Wait Time (queue-level not meaningful here)
      '0:00:00',                                // AH CSR Avg Abd Wait Time
      // AI Queue Split: '' ON PURPOSE. An INV-23 sentinel already IS a single
      // queue -- its name is col C -- so there is nothing to split. A reader
      // must therefore ask "is this DATE split-aware?" (does any agent row
      // carry a non-empty AI) rather than testing row by row, or every
      // sentinel would read as a pre-Phase-1 row.
      '',
      0,                                        // AJ After-hours answered: per-agent only (Batch 3)
      0                                         // AK After-hours TTT sec: per-agent only (Batch 3)
    ]);
  });

  if (!outputRows.length) {
    Logger.log('DQE: No agent rows produced for ' + callDateStr + '.');
    refuseIfForce_('no agent rows produced for ' + callDateStr);
    return;
  }
  if (splitProbe) { splitProbe.callDate = callDateStr; return; }   // F41-0: nothing below runs

  // Sub-queue Phase 1 added col AI (35). Sheets does NOT auto-expand columns --
  // getRange/setValues past getMaxColumns() throws -- so a sheet created before
  // Phase 1 must be widened BEFORE any col-35 access below, or the first build
  // after deploy would throw and lose that day. Idempotent: a sheet already
  // >= 35 wide is untouched.
  // Batch 3 added AJ/AK (36-37): same rule, same idempotent widen.
  const DQE_WRITE_WIDTH = 37;
  if (dqeSheet.getMaxColumns() < DQE_WRITE_WIDTH) {
    dqeSheet.insertColumnsAfter(dqeSheet.getMaxColumns(),
      DQE_WRITE_WIDTH - dqeSheet.getMaxColumns());
    Logger.log('DQE: widened sheet to ' + DQE_WRITE_WIDTH
      + ' columns (AI queue split, AJ/AK after-hours).');
  }
  // Batch 3: label the two new columns the first time they are blank, so a
  // widened sheet does not carry two headerless columns. Never rewritten.
  if (!String(dqeSheet.getRange(1, 36).getValue() || '').trim()) {
    dqeSheet.getRange(1, 36, 1, 2).setValues([['After-Hrs Answered', 'After-Hrs TTT (sec)']]);
  }

  // Force col D to plain text so "1003,183" isn't reformatted as a number
  dqeSheet.getRange(1, 4, dqeSheet.getMaxRows(), 1).setNumberFormat('@');

  // Same treatment for cols AD/AE/AF: these store comma-joined parent
  // IDs / leg IDs / timestamps. Without plain-text format, Sheets
  // coerces multi-value strings like "1776834710895,1776834710896" to
  // a Number, loses precision past 2^53, and re-renders the value with
  // thousand separators -- which downstream code then splits on the
  // commas as if they were ID separators. Single-value rows happened
  // to escape the bug.
  dqeSheet.getRange(1, 30, dqeSheet.getMaxRows(), 3).setNumberFormat('@');

  // Same category as AD-AF: cols K-AC (the 19 half-hour slot columns) carry
  // comma-joined CST missed-time strings. A SINGLE-timestamp cell (e.g.
  // "10:23:33") gets coerced by Sheets into a time VALUE unless the column is
  // plain text -- it then renders as the epoch date "12/30/1899" (or a raw
  // serial decimal), and getDisplayValues returns that garbage instead of the
  // time. Multi-value cells escape (not a parseable single time). Plain-text
  // the whole slot block so single- and multi-value rows are both stored as text.
  dqeSheet.getRange(1, 11, dqeSheet.getMaxRows(), 19).setNumberFormat('@');

  // Sub-queue Phase 1: col AI holds a JSON blob whose values contain
  // comma-joined time strings. Same coercion class as AD-AF and K-AC -- plain
  // text it for the same reason, BEFORE it can ever be written unformatted.
  dqeSheet.getRange(1, 35, dqeSheet.getMaxRows(), 1).setNumberFormat('@');

  const firstBlank = dqeSheet.getLastRow() + 1;
  // The whole-column setNumberFormat('@') calls above only reach the prior
  // getMaxRows(); an append that SPILLS PAST it (the sheet auto-expands during
  // setValues) would land multi-value AD/AE/AF + K-AC cells in default-formatted
  // rows and re-coerce them (the abParentIds / slot-timestamp coercion bug).
  // Plain-text the EXACT rows we're about to write first, so spilled rows are
  // protected too (getRange auto-expands the sheet, then formats).
  dqeSheet.getRange(firstBlank, 4,  outputRows.length, 1).setNumberFormat('@');
  dqeSheet.getRange(firstBlank, 11, outputRows.length, 19).setNumberFormat('@');
  dqeSheet.getRange(firstBlank, 30, outputRows.length, 3).setNumberFormat('@');
  dqeSheet.getRange(firstBlank, 35, outputRows.length, 1).setNumberFormat('@');
  dqeSheet.getRange(firstBlank, 1, outputRows.length, outputRows[0].length).setValues(outputRows);
  // Phase 1 (date-column normalization): col B is written a SECOND time, as a
  // DATE. `callDateStr` is a coercible "M/D/YYYY" string, yet the 2026-09-10
  // census found every row since the 2026-03-09 cutover holding TEXT in an
  // automatic-format cell -- setValues did not coerce it -- while the old
  // pipeline's rows are real Dates. A mixed column cannot be sorted
  // chronologically (Sheets groups Date before text), so the sort below was
  // ordering the sheet only by the accident that every Date row happened to
  // be older than every text row. Writing the Date separately is the pattern
  // the CDR writer already uses for its own date column (autoImport.js:
  // `raw.map(() => [dateObj])`) and never depends on string coercion.
  // `outputRows[1]` stays the string: the Neon mirror below reads it
  // (`callDate: r[1]`) and parseDateForNeon expects text. The dup guard reads
  // col B through getDisplayValues + displayToDate, which sees "3/9/2026"
  // either way. R46: the instant is midnight in the SPREADSHEET's timezone
  // (dateAtSheetMidnight_ above), never `callDateObj` itself -- that is
  // script-TZ midnight, which the sheet renders as 23:00 of the previous day.
  // Pinned by pipeline-build.test.js; the repair in sheetRepairs.js builds the
  // same instant, so the two eras sort as one. If the zone cannot place the
  // date (null), col B is left as the text the main write put there -- the
  // pre-Phase-1 shape, which repairDqeDateNormalize() converts later.
  const colBDate = dateAtSheetMidnight_(dqeSheet.getParent().getSpreadsheetTimeZone(),
    callDateObj.getFullYear(), callDateObj.getMonth() + 1, callDateObj.getDate());
  if (colBDate) {
    dqeSheet.getRange(firstBlank, 2, outputRows.length, 1)
            .setValues(outputRows.map(function () { return [colBDate]; }));
  } else {
    Logger.log('DQE: col B left as text "' + callDateStr + '" -- dateAtSheetMidnight_ could not '
      + 'place it in the spreadsheet TZ; repairDqeDateNormalize() converts it later.');
  }

  const newLastRow = dqeSheet.getLastRow();
  // PIPE-5 (broad-scan 2026-10-12): the STANDALONE build (cdr-report's daily
  // trigger) runs in another project from cdr-import's bulk chain and Manual
  // Export, whose force path deletes rows from a date-column read -- a sort
  // landing between the read and the delete removes OTHER dates' rows. While
  // their CR-5 marker is fresh the sort is skipped (the nightly sort check
  // orders the sheet later); the inline build runs inside that same chain and
  // never passes the opt.
  const deferSort = !!(opts && opts.deferSortWhileBulk) && dqeBulkMarkerFresh_(dqeSheet.getParent());
  if (deferSort) {
    Logger.log('DQE: post-write sort SKIPPED -- a cdr-import bulk run / Manual Export is in progress '
      + '(CR-5 marker); the nightly sort check orders the sheet later.');
  } else if (newLastRow > 2) {
    // CAP-7 (broad-scan 2026-11-09): the rows above are already written. A
    // throw from this sort used to escape the build, so the caller logged a
    // `:DQE` failure and emailed "DQE was NOT refreshed" (false), and the
    // Neon mirror and the success row below never ran. Log the sort failure
    // under its own FAILURE-ONLY step (INV-44: it ages out after 4 days, so
    // it does not depend on the optional nightly sort check to clear it;
    // the next build's sort, or that check, re-orders the sheet) and carry on.
    try {
      dqeSheet.getRange(2, 1, newLastRow - 1, dqeSheet.getLastColumn())
              .sort({ column: 2, ascending: true });
    } catch (sortErr) {
      Logger.log('DQE: post-write sort threw (rows are written): %s', sortErr);
      try {
        logPipelineHealth_(dqeSheet.getParent(), {
          step:       'buildDQE:sort',
          status:     'failure',
          rows:       null,
          durationMs: null,
          notes:      'callDate=' + callDateStr + ' | post-write sort threw: '
                    + (sortErr && sortErr.message ? sortErr.message : sortErr)
                    + ' -- the rows are written; the sheet may be out of date order until the '
                    + 'next build or the nightly sort check re-sorts it (Operator State #61)',
        });
      } catch (pipelineLogErr) { /* best-effort */ }
    }
  }

  Logger.log('DQE: Wrote ' + outputRows.length + ' agent rows for ' + callDateStr + '.');

  // ── Phase 3 — Mirror to Neon ────────────────────────────────────────────────
  // Failure is logged + emailed via notifyNeonWriteFailure; sheet write stands.
  // skipNeon (bulk rebuild path, opts.skipNeon=true): defer the per-date Neon
  // mirror -- its JDBC latency is the dominant per-date cost in a force-rebuild.
  // The bulk caller runs ONE batched DO-UPDATE pass (backfillDQEHistoryUpsert,
  // cdr-report) after the whole rebuild instead. Daily / standalone callers
  // omit opts so the real-time mirror is unchanged.
  if (opts && opts.skipNeon) {
    Logger.log('DQE: skipNeon=true — deferring Neon mirror (run '
      + 'backfillDQEHistoryUpsert() after the rebuild).');
  } else {
  try {
    const neonRows = outputRows.map(function(r) {
      return {
        monthYear:        r[0],
        callDate:         r[1],
        agentName:        r[2],
        queueExtensions:  r[3],
        totalUnique:      r[4],
        totalRung:        r[5],
        totalMissed:      r[6],
        totalAnswered:    r[7],
        ttt:              r[8],
        att:              r[9],
        slots:            r.slice(10, 29),
        abParentIds:      r[29],
        abMissedIds:      r[30],
        abMissedTimes:    r[31],
        avgAbdWait:       r[32],
        csrAvgAbdWait:    r[33],
        queueSplit:       r[34],       // AI -- sub-queue Phase 1
        afterHoursAnswered: r[35],     // AJ -- Batch 3
        afterHoursTtt:      r[36]      // AK -- Batch 3 (integer seconds)
      };
    });
    // IMP-5: the build's rows are the COMPLETE set for callDate --
    // authoritative replace, so a force re-import whose rebuilt set is a
    // SUBSET (e.g. an agent consolidated under an alias) removes the
    // stale rows from dqe_history instead of leaving a phantom split.
    var neonResult = writeDQERowsToNeon(neonRows, { authoritative: true });
    if (neonResult && neonResult.skipped) {
      Logger.log('DQE: Neon write skipped (%s rows — Neon unreachable).', neonResult.skipped);
      // F4: a mirror-only skip (Neon unreachable, sheet write OK) does NOT
      // throw, so the daily toast's unified Neon flag can read "Neon ✓" while
      // dqe_history wasn't refreshed. Per CLAUDE.md the DQE mirror status is
      // intentionally NOT folded into that toast -- instead it's meant to
      // surface in Pipeline Health. Log that row here so the divergence is
      // actually visible to admins (and the F2 re-mirror heals it next run).
      try {
        logPipelineHealth_(dqeSheet.getParent(), {
          step:       'buildDQE:neon',
          status:     'failure',
          rows:       neonResult.skipped,
          durationMs: null,
          notes:      'callDate=' + callDateStr + ' | Neon unreachable; dqe_history NOT refreshed',
        });
      } catch (pipelineLogErr) { /* best-effort */ }
    } else {
      Logger.log('DQE: Mirrored ' + neonRows.length + ' rows to Neon.');
    }
  } catch (neonErr) {
    notifyNeonWriteFailure('buildDQEHistoricalData (' + callDateStr + ')', neonErr.message);
    // F4: also leave a Pipeline Health row (see the skip branch above) so a
    // DQE->Neon write error is visible in the admin panel, not only in the
    // notify email -- the toast's Neon flag stays green for this case.
    try {
      logPipelineHealth_(dqeSheet.getParent(), {
        step:       'buildDQE:neon',
        status:     'failure',
        rows:       null,
        durationMs: null,
        notes:      'callDate=' + callDateStr + ' | Neon write error: ' + neonErr.message,
      });
    } catch (pipelineLogErr) { /* best-effort */ }
  }
  }  // end else (skipNeon)

  // CAP-2 (broad-scan 2026-11-09): the rows above were written WITHOUT the
  // roster canonicalization (or without the alias overrides) because that
  // read threw twice. The build still runs -- a day of slightly wrong names
  // beats a day with none -- but it must not pass as a clean success: this
  // failure-only row (INV-44) names the date and the repair.
  if (ROSTER_CANONICAL.readError || ROSTER_CANONICAL.aliasError) {
    try {
      logPipelineHealth_(dqeSheet.getParent(), {
        step:       'buildDQE:roster',
        status:     'failure',
        rows:       outputRows.length,
        durationMs: null,
        notes:      'callDate=' + callDateStr + ' | '
                  + (ROSTER_CANONICAL.readError
                      ? 'the DO NOT EDIT! roster could not be read (' + ROSTER_CANONICAL.readError
                        + ') -- agent names were written AS RECEIVED, not matched to the roster'
                      : 'the Agent Alias Overrides sheet could not be read (' + ROSTER_CANONICAL.aliasError
                        + ') -- alias overrides were NOT applied')
                  + '. Force re-import this date to rebuild it with the right names.',
      });
    } catch (pipelineLogErr) { /* best-effort */ }
  }

  // Pipeline Health: append a success row so the admin can see at a
  // glance "the daily DQE rebuild ran for 2026-05-19 and wrote 240
  // rows in 4.2s". Best-effort; a logging failure must not affect
  // the build's success.
  try {
    logPipelineHealth_(dqeSheet.getParent(), {
      step:       'buildDQE',
      status:     'success',
      rows:       outputRows.length,
      durationMs: Date.now() - __pipelineStartMs,
      // S6: each project's own deployed-build stamp rides the note
      // (buildStamp.js; typeof-guarded so both INV-16 copies stay
      // byte-identical and a project without the stamp file logs nothing).
      notes:      'callDate=' + callDateStr + (unparsedStartCount
                    ? ' | WARN: ' + unparsedStartCount + ' leg(s) had unparseable START_TIME (dropped from in-window counts)'
                    : '')
                + (typeof PROJECT_BUILD_STAMP_ !== 'undefined'
                    ? ' | build: ' + PROJECT_BUILD_STAMP_ : ''),
    });
  } catch (pipelineLogErr) {
    Logger.log('buildDQE: pipeline-health log failed (non-fatal): %s', pipelineLogErr);
  }
  // ST3: the date's DQE rows were rebuilt under this code's rules.
  recordBuildLedger_(dqeSheet.getParent(), callDateObj.getFullYear() + '-'
    + String(callDateObj.getMonth() + 1).padStart(2, '0') + '-'
    + String(callDateObj.getDate()).padStart(2, '0'), 'DQE', outputRows.length);
}

/**
 * Appends a row to the Pipeline Health sheet in the supplied
 * spreadsheet. Best-effort: any failure (missing sheet, schema
 * change, etc.) is logged and swallowed -- pipeline-health logging
 * must never block or fail the pipeline. Schema is owned by the
 * Department Dashboard's Config.gs PIPELINE_HEALTH_HEADERS; if that
 * changes, this writer's column ordering must change in lockstep.
 */
function logPipelineHealth_(ss, event) {
  try {
    if (!ss) return;
    const sheet = ss.getSheetByName('Pipeline Health');
    if (!sheet) return;   // setup() in the dashboard creates this
    sheet.appendRow([
      new Date(),
      event && event.step       ? String(event.step)   : '',
      event && event.status     ? String(event.status) : '',
      event && event.rows       != null ? event.rows       : '',
      event && event.durationMs != null ? event.durationMs : '',
      event && event.notes      ? String(event.notes)  : '',
    ]);
  } catch (e) {
    try { Logger.log('logPipelineHealth_ failed: %s', e); } catch (e2) {}
  }
}


// ── ST3 (broad-scan cycle 261, owner option B): the per-date BUILD LEDGER ─────
// Nothing else records which code built a given date: a rule that is not
// retroactive (TT-1, DCA, OBX, NX-2 ...) leaves every date built before it on
// the old rule, and the only trace was a note on a Pipeline Health row. Each
// writer below appends ONE row when it actually REBUILDS a date's output --
// never on a dup-guard no-op or a refusal -- and the dashboard's Health page
// (SystemHealth.gs, `rule-register`) compares each date's latest version per
// output with its rule list (IMPORT_RULE_CHANGES_), naming the dates still on
// an older rule.
//
// THE RULE FOR A NEW NON-RETROACTIVE RULE: bump BUILD_LEDGER_RULES_VERSION_
// here (BOTH INV-16 copies) and add an IMPORT_RULE_CHANGES_ entry with that
// version and the outputs it changes; tests/unit/build-ledger.test.js fails when
// the two disagree. A version names the WHOLE code state, so a date recorded at
// version N carries every rule up to N.
//
// Append-only (no read-modify-write, so the two projects can never overwrite
// each other's row); the reader takes the latest row per (date, output).
// FO-261-12: CDR / QCD / CSR Transfer (autoImport's daily blocks and the bulk
// batch archive) and DirectCalls (the per-call direct_calls list) record too.
// Every cell is plain text (`@`) -- an ISO date string would otherwise coerce
// to a Date (the F-3 class). Best-effort: a ledger failure never fails a build.
// The tab is created on first use, trimmed to its six columns (#62).
var BUILD_LEDGER_SHEET_ = 'Build Ledger';
var BUILD_LEDGER_RULES_VERSION_ = 4;   // v4: PNA-1 (CSR Transfer + the QCD CSR rows match csr_team on the ROSTER-canonical name). v3: CNH-7 (such a call is MARKED in inbound_calls and left out of inbound figures). v2: CNH-3 (it is the placer's outbound call)
var BUILD_LEDGER_HEADERS_ = ['Date', 'Output', 'Built At', 'Rules Version', 'Rows', 'Build Stamp'];
var BUILD_LEDGER_OUTPUTS_ = ['DQE', 'Direct', 'Inbound', 'Outbound', 'CDR', 'QCD', 'CSR', 'DirectCalls'];   // FO-261-12 added the last four

function recordBuildLedger_(ss, iso, output, rows) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return false;
    if (BUILD_LEDGER_OUTPUTS_.indexOf(output) === -1) return false;
    if (!ss) return false;   // the per-call writers pass buildLedgerTargetSs_() (inboundCalls.js)
    const width = BUILD_LEDGER_HEADERS_.length;
    let sheet = ss.getSheetByName(BUILD_LEDGER_SHEET_);
    if (!sheet) {
      sheet = ss.insertSheet(BUILD_LEDGER_SHEET_);
      const extra = sheet.getMaxColumns() - width;
      if (extra > 0) sheet.deleteColumns(width + 1, extra);
      const head = sheet.getRange(1, 1, 1, width);
      head.setNumberFormat('@');
      head.setValues([BUILD_LEDGER_HEADERS_]);
    }
    if (sheet.getMaxColumns() < width) sheet.insertColumnsAfter(sheet.getMaxColumns(), width - sheet.getMaxColumns());
    const row = sheet.getLastRow() + 1;
    if (row > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 200);
    const range = sheet.getRange(row, 1, 1, width);
    range.setNumberFormat('@');
    range.setValues([[
      String(iso), String(output), new Date().toISOString(), String(BUILD_LEDGER_RULES_VERSION_),
      rows == null ? '' : String(rows),
      typeof PROJECT_BUILD_STAMP_ !== 'undefined' ? String(PROJECT_BUILD_STAMP_) : '',
    ]]);
    return true;
  } catch (e) {
    try { Logger.log('recordBuildLedger_ failed (non-fatal): %s', e); } catch (e2) {}
    return false;
  }
}


// ── INV-24 canonicalization, shared (PC-1, broad-scan 2026-10-01) ────────────
// Drop the WHOLE parenthetical (parens + contents): catches the nickname-omitted
// form "Roman Paulose".
function dqeStripParens_(name) {
  return String(name || '').replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
}
// Drop ONLY the parenthesis characters, KEEP the contents:
// "Roman (Robin) Paulose" -> "Roman Robin Paulose" -- the un-parenthesized
// nickname form the feed emits (the ~90% orphan case).
function dqeFlattenParens_(name) {
  return String(name || '').replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * The INV-24 rule, against a loadRosterCanonicalNames_() result. Admin-curated
 * overrides (Agent Alias Overrides) win over both the roster-exact match and
 * the paren normalization; then an exact roster name is kept; then BOTH
 * normalized forms (strip + flatten) are matched against every roster name's
 * keys and the name is rewritten ONLY on a UNIQUE roster match -- ambiguous
 * (>1) or unknown (0) names are preserved as-is, never a wrong guess. Shared by
 * buildDQEHistoricalData and (cdr-import) the per-call capture writers.
 */
function canonicalizeAgentNameWith_(rosterCanonical, rawName) {
  if (!rawName || !rosterCanonical) return rawName;
  // Admin-curated overrides (Agent Alias Overrides sheet) take
  // precedence over both the roster-exact match and the paren
  // normalization. Lets an admin rename a typo-orphan like
  // "Sarah Q. Smith" -> "Sarah Smith" without having to add the orphan
  // form into the roster cell. Loaded inside ROSTER_CANONICAL.aliasMap.
  if (rosterCanonical.aliasMap && rosterCanonical.aliasMap[rawName]) {
    return rosterCanonical.aliasMap[rawName];
  }
  if (rosterCanonical.canonicalSet && rosterCanonical.canonicalSet[rawName]) return rawName;
  // Match against BOTH normalized forms of every roster name (strip +
  // flatten, both registered in strippedMap). Union the candidates and
  // canonicalize ONLY on a unique roster match; ambiguous (>1) or unknown
  // (0) names are preserved as-is -- never a wrong guess.
  const keys = [dqeStripParens_(rawName), dqeFlattenParens_(rawName)];
  const seen = {};
  const cands = [];
  const map = rosterCanonical.strippedMap || {};
  for (let k = 0; k < keys.length; k++) {
    const list = keys[k] && map[keys[k]];
    if (!list) continue;
    for (let j = 0; j < list.length; j++) {
      if (!seen[list[j]]) { seen[list[j]] = true; cands.push(list[j]); }
    }
  }
  if (cands.length === 1) return cands[0];
  return rawName;
}

// ── Roster canonical-name loader ──────────────────────────────────────────────
// Reads the "DO NOT EDIT!" roster sheet (Department Dashboard's
// roster) from the same spreadsheet that holds Raw Data, builds two
// lookups used to canonicalize agent names in the build:
//   canonicalSet[name]              -> true if name is on the roster exactly
//   strippedMap[strippedName]       -> array of canonical roster names whose
//                                      paren-stripped form equals strippedName
//
// Returns empty maps if the roster sheet is missing or empty so the
// build still runs (just without name canonicalization).
//
// CAP-2 (broad-scan 2026-11-09): a read that THROWS is a different thing
// from a sheet that is not there. It used to return the same empty maps with
// only a Logger line, so one transient Sheets error wrote a whole day of
// un-canonicalized names under a plain success row (and the dup-guard then
// kept a non-force re-import from healing it). Each read is now tried twice;
// if it still fails the result carries `readError` (the roster) or
// `aliasError` (the overrides sheet) and the DQE build logs a failure row.
// The function still never throws -- every caller keeps its contract.
//
// Roster layout pinned by the dashboard's Config.gs ROSTER constants:
//   HEADER_ROW=1, DATA_START_ROW=2, DEPT_FIRST_COL=6 (F).
// Dept block ends at the first blank cell in the header row; columns
// past that are unrelated reference data and must be ignored.
// Agent cells are formatted "Name, ext1, ext2" -- name is everything
// before the first comma.
function loadRosterCanonicalNames_(anySheet) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return loadRosterCanonicalNamesOnce_(anySheet);
    } catch (e) {
      lastErr = e;
      Logger.log('loadRosterCanonicalNames_ failed (attempt %s of 2): %s', attempt + 1, e);
    }
  }
  return { canonicalSet: {}, strippedMap: {}, aliasMap: {},
           readError: String(lastErr && lastErr.message ? lastErr.message : lastErr) };
}

// One read attempt. THROWS on a roster read error (the caller retries);
// returns empty maps for a missing / empty roster, exactly as before.
function loadRosterCanonicalNamesOnce_(anySheet) {
  const empty = { canonicalSet: {}, strippedMap: {}, aliasMap: {} };
  {
    // PC-1: a Spreadsheet works too (the per-call writers hold no sheet).
    const ss = !anySheet ? SpreadsheetApp.getActive()
      : (typeof anySheet.getSheetByName === 'function' ? anySheet : anySheet.getParent());
    const sheet = ss.getSheetByName('DO NOT EDIT!');
    if (!sheet) return empty;
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();
    const DEPT_FIRST_COL = 6;
    if (lastRow < 2 || lastCol < DEPT_FIRST_COL) return empty;

    const headerRow = sheet.getRange(1, DEPT_FIRST_COL, 1, lastCol - DEPT_FIRST_COL + 1)
                           .getValues()[0];
    let deptColCount = 0;
    for (let i = 0; i < headerRow.length; i++) {
      if (!String(headerRow[i] || '').trim()) break;
      deptColCount++;
    }
    if (deptColCount === 0) return empty;

    const block = sheet.getRange(2, DEPT_FIRST_COL, lastRow - 1, deptColCount).getValues();
    const canonicalSet = {};
    const strippedMap = {};

    for (let r = 0; r < block.length; r++) {
      for (let c = 0; c < block[r].length; c++) {
        const raw = String(block[r][c] || '').trim();
        if (!raw) continue;
        const name = (raw.split(',')[0] || '').trim();
        if (!name) continue;
        if (canonicalSet[name]) continue;
        canonicalSet[name] = true;
        // Register the canonical name under TWO normalized keys so BOTH feed
        // variants resolve (see canonicalizeAgentName):
        //   strip   = drop the whole parenthetical -> "Roman Paulose"
        //             (nickname omitted)
        //   flatten = drop only the ( ) chars, keep words -> "Roman Robin
        //             Paulose" (nickname un-parenthesized, the ~90% case)
        // A no-paren roster name yields strip === flatten (one key); per-key
        // dedup stops it self-colliding into a false >1 (ambiguous) match.
        const stripped  = name.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
        const flattened = name.replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
        [stripped, flattened].forEach(function (key) {
          if (!key) return;
          if (!strippedMap[key]) strippedMap[key] = [];
          if (strippedMap[key].indexOf(name) === -1) strippedMap[key].push(name);
        });
      }
    }

    // Admin-curated alias overrides. Schema owned by the dashboard's
    // Config.gs AGENT_ALIAS_OVERRIDES_HEADERS: Old Name | Canonical
    // Name | Active | Added By | Added At | Notes. The dashboard's
    // Orphan Fix modal writes here; we read at build time so future
    // imports get canonicalized without further admin action.
    // Best-effort: missing or empty sheet leaves aliasMap = {} and
    // the build behaves exactly as before this feature shipped.
    let aliasMap = {};
    let aliasError = null;
    for (let aliasTry = 0; aliasTry < 2; aliasTry++) {
      aliasMap = {};
      aliasError = null;
      try {
        const aliasSheet = ss.getSheetByName('Agent Alias Overrides');
        if (aliasSheet) {
          const aLastRow = aliasSheet.getLastRow();
          if (aLastRow >= 2) {
            const aRows = aliasSheet.getRange(2, 1, aLastRow - 1, 3).getValues();
            for (let i = 0; i < aRows.length; i++) {
              const oldName = String(aRows[i][0] || '').trim();
              const canonical = String(aRows[i][1] || '').trim();
              if (!oldName || !canonical) continue;
              const rawActive = aRows[i][2];
              const active = !(rawActive === false || rawActive === 'FALSE'
                            || rawActive === 'false' || rawActive === 0
                            || rawActive === 'no' || rawActive === 'No');
              if (!active) continue;
              // First write wins on duplicate oldName entries.
              if (!aliasMap[oldName]) aliasMap[oldName] = canonical;
            }
          }
        }
        break;
      } catch (aliasErr) {
        aliasError = String(aliasErr && aliasErr.message ? aliasErr.message : aliasErr);
        Logger.log('loadRosterCanonicalNames_: alias overrides read failed (attempt %s of 2): %s', aliasTry + 1, aliasErr);
      }
    }

    const loaded = { canonicalSet: canonicalSet, strippedMap: strippedMap, aliasMap: aliasError ? {} : aliasMap };
    if (aliasError) loaded.aliasError = aliasError;
    return loaded;
  }
}

// ── Test function ─────────────────────────────────────────────────────────────
// WARNING: testDQEBuild, installDQEBuildTrigger, and runDailyDQEBuild_ below
// are designed for the cdr-report project only. In cdr-import they appear
// because INV-16 requires this file to be byte-identical across both projects.
// Do NOT create a trigger for runDailyDQEBuild_ in the cdr-import project --
// it would target the wrong spreadsheet. Use processIntegratedHistory instead.

function testDQEBuild() {
  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const rawSheet = ss.getSheetByName('Raw Data');
  const dqeSheet = ss.getSheetByName('DQE Historical Data');

  if (!rawSheet) { Logger.log('ERROR: "Raw Data" sheet not found.');            return; }
  if (!dqeSheet) { Logger.log('ERROR: "DQE Historical Data" sheet not found.'); return; }

  buildDQEHistoricalData(rawSheet, dqeSheet);
}

// ── Daily trigger ─────────────────────────────────────────────────────────────
// The daily DQE rebuild used to live as a time trigger created by hand
// in the Apps Script editor -- invisible to the repo and easy to lose
// on a fresh deploy.  Install / uninstall functions below let an
// admin manage it from the CDR Tools menu (or by running these
// functions directly from the editor).
//
// The trigger fires at DQE_DAILY_TRIGGER_HOUR each morning, runs the
// build against the active spreadsheet, and emails the configured
// alert address on failure (reuses NEON_WRITE_CONFIG.alertEmail from
// neonWrite.js -- same Apps Script project, shared global scope).
// Weekend skip is intentional: matches the alert engine's behavior
// (INV-33) since there's no upstream raw data on Sat / Sun.

const DQE_DAILY_TRIGGER_HOUR = 7;   // 7 AM script TZ (America/Chicago)

// PIPE-5: cdr-import's CR-5 "bulk in progress" marker (spreadsheet
// DeveloperMetadata), read here so the standalone build can defer its sort.
// Same key and the same 45-minute staleness rule as cdr-report's
// hsBulkInProgress_; historical-sort.test.js holds all three keys equal.
var DQE_BULK_MARKER_KEY_ = 'cdrImport.bulkInProgress';
var DQE_BULK_MARKER_MAX_AGE_MIN_ = 45;
function dqeBulkMarkerFresh_(ss) {
  try {
    if (!ss || typeof ss.createDeveloperMetadataFinder !== 'function') return false;
    var newest = null;
    ss.createDeveloperMetadataFinder().withKey(DQE_BULK_MARKER_KEY_).find().forEach(function (m) {
      var t = Date.parse(m.getValue());
      if (!isNaN(t) && (newest === null || t > newest)) newest = t;
    });
    return newest !== null && (Date.now() - newest) / 60000 <= DQE_BULK_MARKER_MAX_AGE_MIN_;
  } catch (e) { return false; }
}

function runDailyDQEBuild_() {
  const startMs = Date.now();
  try {
    const now = new Date();
    const dow = now.getDay();   // 0 = Sun, 6 = Sat
    if (dow === 0 || dow === 6) {
      Logger.log('runDailyDQEBuild_: skipping weekend (%s)', now);
      return;
    }
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const rawSheet = ss.getSheetByName('Raw Data');
    const dqeSheet = ss.getSheetByName('DQE Historical Data');
    if (!rawSheet || !dqeSheet) {
      throw new Error('Raw Data or DQE Historical Data sheet missing.');
    }
    buildDQEHistoricalData(rawSheet, dqeSheet, { deferSortWhileBulk: true });   // PIPE-5
  } catch (e) {
    Logger.log('runDailyDQEBuild_ failed: %s', e);
    // Pipeline Health entry first (cheap; happens locally) so the
    // failure is visible in the admin UI even if the email path
    // also fails.
    try {
      logPipelineHealth_(SpreadsheetApp.getActiveSpreadsheet(), {
        step:       'buildDQE',
        status:     'failure',
        rows:       null,
        durationMs: Date.now() - startMs,
        notes:      (e && e.message) ? e.message : String(e),
      });
    } catch (logErr) { /* best-effort */ }

    const to = (typeof NEON_WRITE_CONFIG !== 'undefined' && NEON_WRITE_CONFIG.alertEmail)
      ? NEON_WRITE_CONFIG.alertEmail : null;
    if (to) {
      try {
        MailApp.sendEmail(
          to,
          '[CDR Report] Daily DQE build failed',
          'runDailyDQEBuild_ threw while rebuilding DQE Historical Data.\n\n'
          + 'Time: ' + new Date() + '\n\n'
          + 'Error: ' + ((e && e.message) ? e.message : String(e)) + '\n\n'
          + 'Stack:\n' + ((e && e.stack) ? e.stack : '(no stack)') + '\n\n'
          + 'The Department Dashboard will keep serving the previous '
          + 'day\'s data until the next successful build.'
        );
      } catch (mailErr) {
        Logger.log('Also failed to email failure: ' + (mailErr && mailErr.message ? mailErr.message : mailErr));
      }
    }
  }
}

function installDQEBuildTrigger_() {
  uninstallDQEBuildTrigger_();
  ScriptApp.newTrigger('runDailyDQEBuild_')
    .timeBased()
    .everyDays(1)
    .atHour(DQE_DAILY_TRIGGER_HOUR)
    .create();
  Logger.log('DQE daily build trigger installed (runs at %s:00 script-TZ).',
             DQE_DAILY_TRIGGER_HOUR);
}

function uninstallDQEBuildTrigger_() {
  const triggers = ScriptApp.getProjectTriggers();
  let removed = 0;
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runDailyDQEBuild_') {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  Logger.log('DQE daily build trigger: removed %s existing trigger(s).', removed);
}

// Editor-callable wrappers (no trailing underscore so they appear in
// the Apps Script editor's Run dropdown and can be invoked from the
// CDR Tools menu).  All they do is delegate.
function installDQEBuildTrigger()   { installDQEBuildTrigger_(); }
function uninstallDQEBuildTrigger() { uninstallDQEBuildTrigger_(); }