/**
 * Caller Lookup -- "explain the full communication history with this number."
 *
 * Admin enters a phone number + date range; the server normalizes the
 * number to the pipeline's canonical "+<digits>" form, HMAC-SHA256 hashes
 * it (HMAC_SECRET -- the SAME secret + normalization the import pipeline
 * and insurance sync use, so the hash matches `inbound_calls.caller_hash`,
 * `outbound_calls.callee_hash`, AND `call_history_phones.phone_hash`),
 * and returns THREE sections over one connection:
 *   - calls: the number's INBOUND calls with per-call outcome, wait/hold,
 *     queue path, and -- for calls captured since the journey extension in
 *     cdr-import/inboundCalls.js -- the full ordered leg-by-leg journey.
 *     Pre-extension rows render the entry->final queue summary only.
 *   - outboundCalls (Option B, cdr-import/outboundCalls.js): per-call
 *     OUTBOUND records -- dialing agent + dept, connected/no-answer, talk /
 *     ring seconds, call_start, journey. Only covers dates since the
 *     outbound capture deployed (+ its ~14-day Call_Legs backfill window).
 *   - outboundHistory: day-level outbound aggregates from
 *     call_history_phones (the CDR sheet's per-agent-day dialed-number
 *     lists) -- the outbound record for dates BEFORE the per-call capture;
 *     per-call detail was never stored for those, so day-level is the
 *     ceiling there. Each section is independently best-effort: a missing
 *     outbound_calls table (dashboard deployed ahead of cdr-import) just
 *     flags meta.outboundAvailable=false without touching the inbound
 *     results.
 *
 * Public entry (callable via google.script.run):
 *   getCallerLookup({ phone, from, to })
 *     -> { meta: { from, to, available, configured, matches, inboundAvailable,
 *                  outboundAvailable, outboundMatches, historyAvailable },
 *          calls: [...], outboundCalls: [...], outboundHistory: [...] }
 *
 * PRIVACY MODEL (do not relax):
 *   - Admin-only (assertAdmin_): this is a caller-targeted lookup.
 *   - The raw number is normalized + hashed IN MEMORY and never stored,
 *     never logged, never returned, and never inlined into SQL -- the hash
 *     is bound as a prepared-statement parameter.
 *   - Responses are intentionally NOT cached: no caller-keyed data sits in
 *     the shared script cache, and the query is a cheap PK-adjacent read.
 *
 * CLR-1 / CLR-2 (owner report 2026-12-23): THE RESULT SAYS HOW FAR IT REACHES.
 * With Neon over its quota the lookup answered from the export tabs -- which
 * are themselves copied from Neon, so they had frozen weeks earlier -- and the
 * screen showed that as the caller's whole history, with no word. Two rules:
 *   - every result carries `meta.recordsThrough` (the newest date each
 *     per-call table reaches) and `meta.recordsBehind` (the dates between that
 *     and the newest imported day, capped at the range asked for), on the live
 *     path and the sheet fallback alike, plus `meta.recordsMissing` (CLR-3:
 *     imported workdays absent from the MIDDLE of the records) and
 *     `meta.recordsFrom` (where they start); the client prints them, and the
 *     fallback note the server always sent (INV-58) is now shown;
 *   - for each date in the range that has a raw `Call_Legs_<date>` tab in the
 *     CDR Import workbook but NO per-call row at all, the tab itself is
 *     searched for the number (`rawCalls`): direction, time, answered or not,
 *     who, talk time. The number is compared in memory and never returned,
 *     stored or logged; a raw call carries no number, no caller name and no
 *     call id. It is a plain reading of the legs, NOT the capture's record --
 *     no journey, no queue path -- and the client says so.
 *
 * Reads Neon via getDashboardNeonConn_ (NeonRead.gs; same NEON_* props +
 * script.external_request scope as the F1 read-back). NEW operator
 * prerequisite: HMAC_SECRET must ALSO be set on the DASHBOARD project's
 * Script Properties (same value as CDR Import / CDR Report) -- without it
 * the lookup returns meta.configured=false and the modal explains the
 * missing property. Index note: the `inbound_calls` PK is
 * (call_date, call_id); for fast hash lookups create
 *   CREATE INDEX IF NOT EXISTS idx_inbound_calls_caller_hash
 *     ON inbound_calls (caller_hash, call_date);
 * (one-time, in the Neon console -- trivial at current volume either way).
 */

const CALLER_LOOKUP_MAX_RANGE_DAYS = 366;
const CALLER_LOOKUP_MAX_CALLS = 200;
// RC-5: the day-level outbound history's row cap (newest kept, meta.historyTruncated past it).
const CALLER_LOOKUP_HISTORY_MAX_ = 1000;

function getCallerLookup(req) {
  assertAdmin_();
  const user = resolveUser_(Session.getActiveUser().getEmail());

  const digits = String((req && req.phone) || '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    throw new Error('Enter a phone number with 10-15 digits.');
  }
  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  const rangeDays = Math.round((new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 1;
  if (rangeDays > CALLER_LOOKUP_MAX_RANGE_DAYS) {
    throw new Error('Range is capped at ' + CALLER_LOOKUP_MAX_RANGE_DAYS + ' days.');
  }

  const out = {
    meta: {
      from: from, to: to, available: true, configured: true,
      matches: 0, truncated: false, generatedAt: new Date().toISOString(),
    },
    calls: [],
  };
  // G4 (cycle 261 E2): a call older than the journey horizon (NEON_RETENTION
  // clears `journey` after journeyDays) arrives with no path and the page
  // falls back to its entry -> final summary. Say where that starts, so an
  // old call's short card reads as "path aged out", not "path was simple".
  try {
    const held = (typeof neonJourneyHeldFromIso_ === 'function') ? neonJourneyHeldFromIso_(null) : '';
    if (held && from < held) out.meta.journeyHeldFrom = held;
  } catch (eJh) { /* best-effort disclosure */ }

  const secret = PropertiesService.getScriptProperties().getProperty('HMAC_SECRET');
  if (!secret) {
    out.meta.available = false;
    out.meta.configured = false;
    return out;
  }
  // Canonical normalization: "+<digits>" -- must stay byte-identical to
  // cdr-import's icExternalNumber_ + cdrHashPhone_ (parity-pinned by
  // tests/unit/caller-lookup.test.js). The CDR delivers US numbers with
  // the country code ("+1XXXXXXXXXX"), so a 10-digit entry ALSO tries the
  // "+1"-prefixed form -- both candidate hashes go into one IN (...) query
  // (a user typing the local number shouldn't get silent zero matches).
  const candidates = callerLookupHashCandidates_(digits);
  const hashes = candidates.map(function (c) { return callerLookupHashPhone_(c, secret); });

  // CLR-2: the raw tabs held for this range (null when the CDR Import workbook
  // is not configured or cannot be opened -- the result then says so).
  const rawCtx = clRawContext_(from, to);

  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return callerLookupSheetFallback_(hashes, from, to, out, user, digits, rawCtx);

    // to_jsonb(c) serializes whatever columns exist, so the reader is
    // compatible with rows written BEFORE the journey extension (they
    // simply lack call_start/journey keys) AND with a not-yet-redeployed
    // cdr-import (no column at all). ONE query, ONE getString.
    const inList = hashes.map(function () { return '?'; }).join(', ');
    // NEO-4: the inner LIMIT is ordered (newest first) so truncation keeps
    // the MOST RECENT calls -- an unordered LIMIT let the planner return an
    // arbitrary (run-to-run unstable) subset for >cap callers. The outer
    // json_agg re-sorts ascending for chronological display, matching the
    // ordered-subquery pattern every sibling capped query uses.
    const sql =
      "SELECT COALESCE(json_agg(t.j ORDER BY t.j->>'call_date', COALESCE(t.j->>'call_start','')), '[]')::text AS j " +
      "FROM (SELECT to_jsonb(c) || jsonb_build_object('insurer', i.insurance_name) AS j " +
        "FROM inbound_calls c LEFT JOIN insurance_numbers i ON i.phone_hash = c.caller_hash " +
        "WHERE c.caller_hash IN (" + inList + ") AND c.call_date BETWEEN ?::date AND ?::date " +
        "ORDER BY c.call_date DESC, c.call_start DESC NULLS LAST " +
        "LIMIT " + (CALLER_LOOKUP_MAX_CALLS + 1) + ") t";
    const stmt = conn.prepareStatement(sql);
    let p = 0;
    hashes.forEach(function (h) { stmt.setString(++p, h); });
    stmt.setString(++p, from);
    stmt.setString(++p, to);
    const rs = stmt.executeQuery();
    const json = rs.next() ? rs.getString('j') : '[]';
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'caller-lookup');
    rs.close(); stmt.close();

    let rows = JSON.parse(json || '[]');
    if (!Array.isArray(rows)) rows = [];
    if (rows.length > CALLER_LOOKUP_MAX_CALLS) {
      // R-2: the inner LIMIT kept the newest rows, but json_agg re-sorted
      // them ASCENDING -- so slice(0, MAX) dropped the caller's MOST RECENT
      // call (exactly the one an admin is usually investigating) instead of
      // the oldest of the fetched window. Keep the tail of the ascending list.
      rows = rows.slice(rows.length - CALLER_LOOKUP_MAX_CALLS);
      out.meta.truncated = true;
    }
    out.calls = rows.map(callerLookupShapeCall_);
    out.meta.matches = out.calls.length;
    out.meta.inboundAvailable = true;   // F34: the inbound read answered

    // ── Outbound (Option B): per-call records from `outbound_calls` -- the
    // SAME hash space (canonical "+<digits>" + HMAC_SECRET), so the candidate
    // hashes match callee_hash directly. Each section is independently
    // best-effort: a missing table (capture not yet deployed) or a per-query
    // error degrades that section to unavailable WITHOUT killing the inbound
    // results the admin already gets today.
    out.meta.outboundAvailable = true;
    out.outboundCalls = [];
    try {
      const obSql =
        "SELECT COALESCE(json_agg(t.j ORDER BY t.j->>'call_date', COALESCE(t.j->>'call_start','')), '[]')::text AS j " +
        "FROM (SELECT to_jsonb(o) AS j FROM outbound_calls o " +
          "WHERE o.callee_hash IN (" + inList + ") AND o.call_date BETWEEN ?::date AND ?::date " +
          "ORDER BY o.call_date DESC, o.call_start DESC NULLS LAST " +
          "LIMIT " + (CALLER_LOOKUP_MAX_CALLS + 1) + ") t";
      const obStmt = conn.prepareStatement(obSql);
      let op = 0;
      hashes.forEach(function (h) { obStmt.setString(++op, h); });
      obStmt.setString(++op, from);
      obStmt.setString(++op, to);
      const obRs = obStmt.executeQuery();
      const obJson = obRs.next() ? obRs.getString('j') : '[]';
      // P30: the outbound + history sections were unmetered -- only the
      // inbound section carried the caller-lookup egress label.
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(obJson ? obJson.length : 0, 'caller-lookup');
      obRs.close(); obStmt.close();
      let obRows = JSON.parse(obJson || '[]');
      if (!Array.isArray(obRows)) obRows = [];
      if (obRows.length > CALLER_LOOKUP_MAX_CALLS) {
        obRows = obRows.slice(obRows.length - CALLER_LOOKUP_MAX_CALLS);   // keep the newest (R-2)
        out.meta.outboundTruncated = true;
      }
      out.outboundCalls = obRows.map(callerLookupShapeOutbound_);
    } catch (obErr) {
      // Undefined-table before the cdr-import deploy lands here too.
      Logger.log('getCallerLookup outbound section unavailable (best-effort): '
        + (obErr && obErr.message ? obErr.message : obErr));
      out.meta.outboundAvailable = false;
    }
    out.meta.outboundMatches = out.outboundCalls.length;

    // ── Historical outbound (day-level): `call_history_phones` aggregates --
    // the CDR sheet's per-agent-day dialed-number lists, mirrored since long
    // before the per-call capture. Fills the outbound story for dates
    // outbound_calls doesn't cover (no time-of-day / per-call rows exist for
    // them -- the data was only ever day-level). Same hash space again.
    out.meta.historyAvailable = true;
    out.outboundHistory = [];
    // RC-5 (broad-scan 2026-11-24, scan F12): the read stopped at the NEWEST
    // 1000 rows with nothing said -- for a busy line (an insurer many agents
    // dial) that was ~a month, all of it after the per-call capture began, so
    // the pre-capture dates this section exists for never arrived and it read
    // "no earlier activity". It now reads ONLY the dates before the outbound
    // capture (the client already drops covered dates) and says when its cap
    // still bites.
    let captureStart = null;
    try {
      const cs = conn.prepareStatement('SELECT MIN(call_date)::text AS s FROM outbound_calls');
      try { cs.setQueryTimeout(30); } catch (te) { /* best-effort */ }
      const csRs = cs.executeQuery();
      captureStart = csRs.next() ? csRs.getString('s') : null;
      csRs.close(); cs.close();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(captureStart || ''))) captureStart = null;
    } catch (csErr) { captureStart = null; }
    if (captureStart) out.meta.historyBefore = captureStart;
    try {
      const hSql =
        "SELECT COALESCE(json_agg(t.j ORDER BY t.j->>'call_date', t.j->>'agent_name'), '[]')::text AS j " +
        "FROM (SELECT jsonb_build_object('call_date', d.call_date::text, " +
            "'department', d.department, 'agent_name', d.agent_name, " +
            "'list_type', p.list_type, 'duration_sec', p.duration_sec, " +
            "'occurrences', p.occurrences) AS j " +
          "FROM call_history_phones p JOIN call_history_dept d ON d.id = p.call_history_id " +
          "WHERE p.phone_hash IN (" + inList + ") AND d.call_date BETWEEN ?::date AND ?::date " +
          (captureStart ? "AND d.call_date < ?::date " : "") +
          "ORDER BY d.call_date DESC LIMIT " + (CALLER_LOOKUP_HISTORY_MAX_ + 1) + ") t";
      const hStmt = conn.prepareStatement(hSql);
      let hp = 0;
      hashes.forEach(function (h) { hStmt.setString(++hp, h); });
      hStmt.setString(++hp, from);
      hStmt.setString(++hp, to);
      if (captureStart) hStmt.setString(++hp, captureStart);
      const hRs = hStmt.executeQuery();
      const hJson = hRs.next() ? hRs.getString('j') : '[]';
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(hJson ? hJson.length : 0, 'caller-lookup');
      hRs.close(); hStmt.close();
      let hRows = JSON.parse(hJson || '[]');
      if (!Array.isArray(hRows)) hRows = [];
      // RC-5: one row past the cap says the cap bit; the rows are date-ascending
      // after json_agg, so the OLDEST is dropped -- the newest 1000 are kept.
      if (hRows.length > CALLER_LOOKUP_HISTORY_MAX_) {
        out.meta.historyTruncated = true;
        hRows = hRows.slice(hRows.length - CALLER_LOOKUP_HISTORY_MAX_);
      }
      out.outboundHistory = callerLookupShapeHistory_(hRows);
    } catch (hErr) {
      Logger.log('getCallerLookup history section unavailable (best-effort): '
        + (hErr && hErr.message ? hErr.message : hErr));
      out.meta.historyAvailable = false;
    }

    // CLR-1 / CLR-2: how far the records reach, and the raw tabs for what they miss.
    const cov = clNeonCoverage_(conn, from, to);
    clFinishCoverage_(out, cov, to, from);
    callerLookupRawSection_(out, digits, rawCtx, cov);

    logReportUsage_('caller-lookup', '(admin)', user, false);
    return out;
  } catch (e) {
    Logger.log('getCallerLookup failed (best-effort): ' + (e && e.message ? e.message : e));
    // SIG-8: only the kind is kept (this read's statement carries caller hashes).
    const why = (conn && typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('caller-lookup', e) : null;
    if (why) out.meta.fallbackReason = why;
    return callerLookupSheetFallback_(hashes, from, to, out, user, digits, rawCtx);
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

// ---------------------------------------------------------------------------
// NEON-DOWN SHEET FALLBACK.
//
// Both export tabs carry the HMAC hash the lookup keys on -- "Inbound Calls"
// col 4 (Caller Hash) and "Outbound Calls" col 3 (Callee Hash) -- so the
// communication history is reconstructible from the sheets alone, with no raw
// number stored anywhere (the hash IS the join key, which is what makes this
// privacy-preserving fallback possible at all).
//
// One section genuinely CANNOT fall back: "Earlier outbound activity" comes
// from the day-level `call_history_phones` aggregates, which have no sheet
// primary -- it degrades to historyAvailable:false and the client's existing
// unavailable state says so, rather than implying the caller had no earlier
// activity. Rows are shaped by the SAME callerLookupShapeCall_ /
// callerLookupShapeOutbound_ as the live path, so the client cannot tell the
// sources apart beyond the disclosure fields.
// ---------------------------------------------------------------------------
var CALLER_LOOKUP_FALLBACK_TAIL_ROWS_ = 4000;

/** Widening tail read of a date-sorted export tab: {grid, through} or null. */
function clSheetTail_(sheetName, width, fromIso) {
  var ss = openSpreadsheet_();
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return null;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  if (sheet.getMaxColumns() < width || sheet.getLastColumn() < width) return null;
  var win = CALLER_LOOKUP_FALLBACK_TAIL_ROWS_;
  var startRow, dates;
  for (;;) {
    startRow = Math.max(2, lastRow - win + 1);
    dates = sheet.getRange(startRow, 1, lastRow - startRow + 1, 1).getDisplayValues();
    var oldest = ncCellDateIso_(dates[0][0]);
    if (startRow === 2 || (oldest && oldest < fromIso)) break;
    win *= 4;
  }
  var through = null;
  for (var i = 0; i < dates.length; i++) {
    var d = ncCellDateIso_(dates[i][0]);
    if (d && (through === null || d > through)) through = d;
  }
  return {
    grid: sheet.getRange(startRow, 1, lastRow - startRow + 1, width).getDisplayValues(),
    through: through,
  };
}

function callerLookupSheetFallback_(hashes, from, to, out, user, digits, rawCtx) {
  try {
    var wanted = {};
    (hashes || []).forEach(function (h) { if (h) wanted[String(h)] = true; });

    var ib = clSheetTail_('Inbound Calls', 22, from);
    var ob = clSheetTail_('Outbound Calls', 12, from);
    if (!ib && !ob) {
      // CLR-2: no Neon and no tab copy -- but the raw tabs may still answer
      // for the days they hold. Only when they cannot either is the whole
      // lookup unavailable.
      out.calls = []; out.outboundCalls = []; out.outboundHistory = [];
      out.meta.inboundAvailable = false; out.meta.outboundAvailable = false; out.meta.historyAvailable = false;
      out.meta.recordsUnavailable = true;
      var none = { inboundThrough: null, outboundThrough: null, inboundDates: {}, outboundDates: {}, knownFrom: from, knownTo: to };
      clFinishCoverage_(out, none, to, from);
      callerLookupRawSection_(out, digits, rawCtx, none);
      if (!(out.meta.raw && out.meta.raw.available)) out.meta.available = false;
      return out;
    }

    // ── Inbound section ──
    // F34 (broad-scan 2026-10-14): the outbound half always said when its tab
    // was missing (outboundAvailable); the inbound half did not, so a missing
    // Inbound Calls tab read as "this caller never called". Say it.
    out.calls = [];
    out.meta.inboundAvailable = !!ib;
    if (ib) {
      var inRows = [];
      for (var i = 0; i < ib.grid.length; i++) {
        var r = ib.grid[i];
        var iso = ncCellDateIso_(r[0]);
        if (!iso || iso < from || iso > to) continue;
        if (!wanted[String(r[3] == null ? '' : r[3]).trim()]) continue;
        inRows.push(callerLookupShapeCall_({
          call_date: iso,
          call_id: String(r[1] == null ? '' : r[1]).trim(),
          insurer: String(r[2] == null ? '' : r[2]).trim(),
          caller_hash: String(r[3] == null ? '' : r[3]).trim(),   // CNH-1: the guard's proof; never shipped
          dial_in_number: String(r[4] == null ? '' : r[4]).trim(),
          disposition: String(r[5] == null ? '' : r[5]).trim(),
          abandon_stage: String(r[6] == null ? '' : r[6]).trim(),
          abandoned_on_hold: String(r[7] == null ? '' : r[7]).trim().toUpperCase() === 'TRUE',
          hold_seconds: Number(r[8]) || 0,
          wait_seconds: r[9] === '' ? null : (Number(r[9]) || 0),
          entry_queue: String(r[10] == null ? '' : r[10]).trim(),
          final_queue: String(r[11] == null ? '' : r[11]).trim(),
          final_dept: String(r[12] == null ? '' : r[12]).trim(),
          num_queues: Number(r[13]) || 0,
          num_transfers: Number(r[14]) || 0,
          call_start: String(r[15] == null ? '' : r[15]).trim(),
          is_internal: String(r[16] == null ? '' : r[16]).trim().toUpperCase() === 'TRUE',
          journey: String(r[17] == null ? '' : r[17]).trim(),
          origin_agent: String(r[18] == null ? '' : r[18]).trim(),
          origin_dept: String(r[19] == null ? '' : r[19]).trim(),
          related_call_id: String(r[20] == null ? '' : r[20]).trim(),
          related_call_kind: String(r[21] == null ? '' : r[21]).trim(),
        }));
      }
      // Chronological, newest kept on truncation (the R-2 rule).
      inRows.sort(function (a, b) {
        return (a.callDate + (a.callStart || '')) < (b.callDate + (b.callStart || '')) ? -1 : 1;
      });
      if (inRows.length > CALLER_LOOKUP_MAX_CALLS) {
        inRows = inRows.slice(inRows.length - CALLER_LOOKUP_MAX_CALLS);
        out.meta.truncated = true;
      }
      out.calls = inRows;
    }
    out.meta.matches = out.calls.length;

    // ── Outbound section ──
    out.outboundCalls = [];
    out.meta.outboundAvailable = !!ob;
    if (ob) {
      var obRows = [];
      for (var o = 0; o < ob.grid.length; o++) {
        var q = ob.grid[o];
        var oiso = ncCellDateIso_(q[0]);
        if (!oiso || oiso < from || oiso > to) continue;
        if (!wanted[String(q[2] == null ? '' : q[2]).trim()]) continue;
        obRows.push(callerLookupShapeOutbound_({
          call_date: oiso,
          call_id: String(q[1] == null ? '' : q[1]).trim(),
          agent_name: String(q[3] == null ? '' : q[3]).trim(),
          agent_ext: String(q[4] == null ? '' : q[4]).trim(),
          department: String(q[5] == null ? '' : q[5]).trim(),
          connected: String(q[6] == null ? '' : q[6]).trim().toUpperCase() === 'TRUE',
          talk_seconds: Number(q[7]) || 0,
          ring_seconds: q[8] === '' ? null : (Number(q[8]) || 0),
          attempts: Number(q[9]) || 1,
          call_start: String(q[10] == null ? '' : q[10]).trim(),
          journey: String(q[11] == null ? '' : q[11]).trim(),
        }));
      }
      obRows.sort(function (a, b) {
        return (a.callDate + (a.callStart || '')) < (b.callDate + (b.callStart || '')) ? -1 : 1;
      });
      if (obRows.length > CALLER_LOOKUP_MAX_CALLS) {
        obRows = obRows.slice(obRows.length - CALLER_LOOKUP_MAX_CALLS);
        out.meta.outboundTruncated = true;
      }
      out.outboundCalls = obRows;
    }
    out.meta.outboundMatches = out.outboundCalls.length;

    // Day-level aggregates have no sheet primary -- honestly unavailable.
    out.outboundHistory = [];
    out.meta.historyAvailable = false;

    out.meta.fallbackSource = 'sheet';
    var t1 = ib && ib.through, t2 = ob && ob.through;
    out.meta.fallbackThrough = (t1 && t2) ? (t1 < t2 ? t1 : t2) : (t1 || t2 || null);
    // CLR-1 / CLR-2: the tab copies' own reach (they are copied FROM Neon, so
    // they stop where Neon stopped), and the raw tabs for the days they lack.
    // A MISSING tab lists no record of that direction at all, so every held
    // day is searched for it ({}); a present tab's dates are complete from
    // `from` on (the tail read widens until it passes it).
    var datesOf = function (tail) {
      var set = {};
      if (!tail) return set;
      for (var k = 0; k < tail.grid.length; k++) { var di = ncCellDateIso_(tail.grid[k][0]); if (di) set[di] = true; }
      return set;
    };
    var firstOf = function (set) { return Object.keys(set).sort()[0] || null; };
    var ibDates = datesOf(ib), obDates = datesOf(ob);
    var covF = { inboundThrough: t1 || null, outboundThrough: t2 || null,
                 inboundFrom: firstOf(ibDates), outboundFrom: firstOf(obDates),
                 inboundDates: ibDates, outboundDates: obDates, knownFrom: from, knownTo: to };
    clFinishCoverage_(out, covF, to, from);
    callerLookupRawSection_(out, digits, rawCtx, covF);
    try { logReportUsage_('caller-lookup', '(admin)', user, false); } catch (eU) { /* best-effort */ }
    return out;
  } catch (e) {
    Logger.log('callerLookupSheetFallback_ failed (best-effort): '
      + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  }
}

// ---------------------------------------------------------------------------
// CLR-1: HOW FAR THE RECORDS REACH.  CLR-2: THE RAW TABS FOR WHAT THEY MISS.
// ---------------------------------------------------------------------------
// The raw tab's columns this reads (cdr-import's IC_COL; parity-pinned by
// caller-lookup.test.js -- a moved column there fails the suite here).
var CL_RAW_COL_ = { CALL_ID: 0, START: 2, DIRECTION: 5, TALK: 6, CALLER: 8, CALLER_NAME: 9, CALLEE: 10,
                    CALLEE_NAME: 11, PARENT_CALL_ID: 14, ANSWERED: 25 };
var CL_RAW_WIDTH_ = 26;            // A..Z: everything above
var CL_RAW_BUDGET_MS_ = 20000;     // tabs not reached inside it are named, never guessed
var CL_RAW_MAX_TABS_ = 31;

/** The raw tabs held inside [from, to]: { ss, held: [iso, newest first] }, or null when the CDR Import workbook is not reachable. */
function clRawContext_(from, to) {
  try {
    var ss = (typeof cbwOpenImport_ === 'function') ? cbwOpenImport_() : null;
    if (!ss) return null;
    var held = [];
    ss.getSheets().forEach(function (sh) {
      var m = /^Call_Legs_(\d{4}-\d{2}-\d{2})$/.exec(String(sh.getName()));
      if (m && m[1] >= from && m[1] <= to) held.push(m[1]);
    });
    held.sort().reverse();
    return { ss: ss, held: held };
  } catch (e) {
    Logger.log('Caller Lookup: the raw call tabs could not be listed: ' + (e && e.message ? e.message : e));
    return null;
  }
}

/**
 * Per table: the oldest and newest date it reaches, and which dates of the
 * range asked for it has any row for (CLR-3: every date, not only those with a
 * raw tab held -- a day Neon never received is a hole whether or not its raw
 * data is still here). One index probe per date, so a year costs 366 of them,
 * never a scan. One statement per table; a table that cannot be read comes
 * back unknown (null), which is never treated as "has nothing".
 */
function clNeonCoverage_(conn, from, to) {
  var lo = from, hi = to;
  // knownFrom..knownTo: the dates the two sets can answer for.
  var out = { inboundThrough: null, outboundThrough: null, inboundFrom: null, outboundFrom: null,
              inboundDates: null, outboundDates: null, knownFrom: lo, knownTo: hi };
  [['inbound_calls', 'inbound'], ['outbound_calls', 'outbound']].forEach(function (t) {
    try {
      var st = conn.prepareStatement(
        'SELECT (SELECT max(call_date)::text FROM ' + t[0] + ') AS m, '
        + '(SELECT min(call_date)::text FROM ' + t[0] + ') AS s, '
        + "COALESCE((SELECT json_agg(x.d) FROM (SELECT g::date::text AS d FROM "
        + "generate_series(?::date, ?::date, interval '1 day') g "
        + 'WHERE EXISTS (SELECT 1 FROM ' + t[0] + " c WHERE c.call_date = g::date)) x), '[]')::text AS j");
      try { st.setQueryTimeout(30); } catch (te) { /* best-effort */ }
      st.setString(1, lo);
      st.setString(2, hi);
      var rs = st.executeQuery();
      var m = null, s = null, j = '[]';
      if (rs.next()) { m = rs.getString('m'); s = rs.getString('s'); j = rs.getString('j'); }
      rs.close(); st.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_((j ? j.length : 0) + (m ? String(m).length : 0), 'caller-lookup');
      out[t[1] + 'Through'] = /^\d{4}-\d{2}-\d{2}$/.test(String(m || '')) ? String(m) : null;
      out[t[1] + 'From'] = /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : null;
      var set = {};
      (JSON.parse(j || '[]') || []).forEach(function (d) { set[String(d)] = true; });
      out[t[1] + 'Dates'] = set;
    } catch (e) {
      Logger.log('Caller Lookup: coverage of ' + t[0] + ' could not be read (best-effort): ' + (e && e.message ? e.message : e));
    }
  });
  return out;
}

/** PURE. 'YYYY-MM-DD' shifted by whole days. */
function clIsoShift_(iso, days) {
  var d = new Date(String(iso) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * PURE. CLR-1: meta.recordsThrough / meta.recordsBehind from a coverage, the
 * range's end and the newest imported day. `expected` is the earlier of the
 * two -- records cannot be expected for a day the import has not written, nor
 * past the range asked for. A table that is unavailable is left out of the
 * comparison (its own note says it is missing).
 *
 * CLR-3 (owner 2026-12-29): recordsMissing -- the imported WORKDAYS inside the
 * range (`workdays`, from the DQE sheet) that a table holds no row for although
 * it reaches past them. After an outage the next good import moves the newest
 * date on, so the tail test alone called such a table current with whole days
 * absent from the middle. A day before a table's first record is not missing
 * (recordsFrom says where it starts), nor is one recordsBehind already names.
 * `workdays` null = the imported days could not be read: nothing is claimed.
 */
function clCoverageMeta_(cov, to, dataThrough, available, workdays) {
  var through = { inbound: (cov && cov.inboundThrough) || null, outbound: (cov && cov.outboundThrough) || null };
  var expected = (dataThrough && dataThrough < to) ? dataThrough : to;
  var lowest = null, counted = 0;
  ['inbound', 'outbound'].forEach(function (k) {
    if (available && available[k] === false) return;
    counted++;
    var t = through[k] || '0000-00-00';
    if (lowest === null || t < lowest) lowest = t;
  });
  var behind = null;
  if (counted && lowest < expected) {
    behind = { from: lowest === '0000-00-00' ? null : clIsoShift_(lowest, 1), to: expected };
  }
  var starts = { inbound: (cov && cov.inboundFrom) || null, outbound: (cov && cov.outboundFrom) || null };
  var missing = (workdays || []).filter(function (d) {
    if (behind && (!behind.from || d >= behind.from)) return false;
    return ['inbound', 'outbound'].some(function (k) {
      if (available && available[k] === false) return false;
      var set = cov && cov[k + 'Dates'];
      return !!(set && through[k] && starts[k] && d >= starts[k] && d <= through[k] && !set[d]);
    });
  });
  return { recordsThrough: through, dataThrough: dataThrough || null, recordsBehind: behind,
           recordsFrom: starts, recordsMissing: missing };
}

/**
 * CLR-3: the workdays in [from, to] the import has written, read from the DQE
 * SHEET's date column (never Neon -- see clFinishCoverage_). Weekends and
 * company holidays are left out: a day nobody worked can hold a stray queue
 * call and no outbound at all. null when the sheet cannot be read.
 */
function clImportedWorkdays_(from, to) {
  try {
    var ss = openSpreadsheet_();
    var sheet = ss.getSheetByName(SHEETS.HISTORICAL);
    var last = sheet ? sheet.getLastRow() : 0;
    if (last < 2) return null;
    var seen = {};
    dqeDateColumnIso_(sheet, last, ss.getSpreadsheetTimeZone()).forEach(function (iso) {
      if (iso && iso >= from && iso <= to) seen[iso] = true;
    });
    return Object.keys(seen).sort().filter(function (iso) {
      var dow = new Date(iso + 'T12:00:00Z').getUTCDay();
      return dow !== 0 && dow !== 6 && !isCompanyHoliday_(iso);
    });
  } catch (e) {
    Logger.log('Caller Lookup: the imported days could not be read: ' + (e && e.message ? e.message : e));
    return null;
  }
}

function clFinishCoverage_(out, cov, to, from) {
  // The newest imported day comes from the DQE SHEET, never getLatestDataDate:
  // under DQE_READ_SOURCE=neon that reads Neon's own newest date, and a Neon
  // that stopped receiving days would then be compared with itself.
  var dataThrough = null;
  try {
    var b = (typeof sheetScanDqeDateBounds_ === 'function') ? sheetScanDqeDateBounds_() : null;
    dataThrough = (b && b.max) ? String(b.max) : null;
  } catch (e) { dataThrough = null; }
  if (!dataThrough) {
    // Unknown: do not expect today's records (today's import has not run).
    dataThrough = clIsoShift_(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), -1);
  }
  var m = clCoverageMeta_(cov, to, dataThrough,
    { inbound: out.meta.inboundAvailable, outbound: out.meta.outboundAvailable },
    clImportedWorkdays_(from, to));
  out.meta.recordsThrough = m.recordsThrough;
  out.meta.dataThrough = m.dataThrough;
  out.meta.recordsBehind = m.recordsBehind;
  out.meta.recordsFrom = m.recordsFrom;
  out.meta.recordsMissing = m.recordsMissing;
}

/** PURE. The digit strings a raw caller / callee cell may hold for the entered number. */
function clRawDigitForms_(digits) {
  var d = String(digits || '').replace(/\D/g, '');
  var set = {};
  if (!d) return set;
  set[d] = true;
  if (d.length === 10) set['1' + d] = true;
  if (d.length === 11 && d.charAt(0) === '1') set[d.slice(1)] = true;
  return set;
}

/** PURE. 'HH:MM:SS' from a raw "M/D/YYYY H:MM:SS" start cell (the capture's icParseTs_ shape), else null. */
function clRawStart_(cell) {
  var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(cell == null ? '' : cell).trim());
  if (!m) return null;
  return ('0' + m[4]).slice(-2) + ':' + m[5] + ':' + m[6];
}

/** PURE. 'YYYY-MM-DD' from the same cell (the capture's call_date), else null. */
function clRawDate_(cell) {
  var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+\d{1,2}:\d{2}:\d{2}$/.exec(String(cell == null ? '' : cell).trim());
  if (!m) return null;
  return m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2);
}

/** PURE. Seconds from an H:MM:SS / MM:SS talk cell (0 when blank or unreadable). */
function clRawSeconds_(cell) {
  var p = String(cell == null ? '' : cell).trim().split(':');
  if (p.length < 2 || p.length > 3 || p.some(function (x) { return !/^\d+$/.test(x); })) return 0;
  return p.reduce(function (a, x) { return a * 60 + Number(x); }, 0);
}

/**
 * PURE. CLR-2: the calls to or from the number in one raw tab's data rows
 * (display values, header removed). `forms` = clRawDigitForms_; `wantFor(iso)`
 * = { inbound, outbound } -- which directions the per-call records lack for a
 * date -- or null when that is not known. It is asked for the call's OWN date
 * (its earliest leg's, the capture's call_date; the tab's date when no leg
 * start can be read), so a call that sits in a neighbouring day's tab is
 * judged, and labelled, by the day it happened. One entry per call tree (the
 * capture's root grouping):
 *   direction  from the EARLIEST leg that names the number -- it as the caller
 *              of an Incoming leg is a call FROM it; it as the callee of an
 *              Outgoing leg is a call TO it (so a call an employee placed and
 *              handed over, whose later legs show the number as caller, is
 *              still read as placed);
 *   answered   some leg is marked Answered WITH talk time (a zero-talk
 *              "Answered" is a queue, menu or recording leg);
 *   people     the staff on the call: the callee of an answered leg when it is
 *              an extension, or the extension that placed the dial. A name
 *              beside an outside number is the caller's own and is never read.
 * Nothing returned is a number, a caller name or a call id.
 */
function clRawCallsFromGrid_(rows, forms, iso, wantFor) {
  var C = CL_RAW_COL_;
  var txt = function (r, i) { return String(r[i] == null ? '' : r[i]).trim(); };
  var isExt = function (v) { return /^\d{2,6}$/.test(v); };
  var isNumber = function (v) { return !!forms[v.replace(/\D/g, '')] && v.replace(/\D/g, '').length >= 10; };
  var groups = {}, order = [];
  (rows || []).forEach(function (r) {
    if (!r) return;
    var own = txt(r, C.CALL_ID);
    if (!own) return;
    var par = txt(r, C.PARENT_CALL_ID);
    var root = (par && par.toUpperCase() !== 'N/A') ? par : own;
    if (!groups[root]) { groups[root] = []; order.push(root); }
    groups[root].push(r);
  });
  var out = [];
  order.forEach(function (root) {
    var legs = groups[root];
    var first = null;   // the earliest leg naming the number, with its direction
    legs.forEach(function (l) {
      var dir = txt(l, C.DIRECTION), start = clRawStart_(l[C.START]) || '99:99:99';
      var as = null;
      if (dir === 'Incoming' && isNumber(txt(l, C.CALLER)) && !/^CallRecording\b/i.test(txt(l, C.CALLEE))) as = 'in';
      else if (dir === 'Outgoing' && isNumber(txt(l, C.CALLEE))) as = 'out';
      if (as && (!first || start < first.start)) first = { as: as, start: start, leg: l };
    });
    if (!first) return;
    var people = [], seen = {}, talk = 0, answered = false, earliest = null, day = null;
    var add = function (name) { if (name && !seen[name]) { seen[name] = true; people.push(name); } };
    legs.forEach(function (l) {
      var st = clRawStart_(l[C.START]), dt = clRawDate_(l[C.START]);
      if (st && dt && (earliest === null || (dt + ' ' + st) < (day + ' ' + earliest))) { earliest = st; day = dt; }
      var sec = clRawSeconds_(l[C.TALK]);
      if (txt(l, C.ANSWERED) && sec > 0) {
        answered = true;
        if (sec > talk) talk = sec;
        if (isExt(txt(l, C.CALLEE))) add(txt(l, C.CALLEE_NAME));
      }
    });
    if (first.as === 'out' && isExt(txt(first.leg, C.CALLER))) add(txt(first.leg, C.CALLER_NAME));
    var want = wantFor(day || iso);
    if (!want || (first.as === 'in' ? !want.inbound : !want.outbound)) return;
    out.push({ callDate: day || iso, callStart: earliest, dir: first.as, answered: answered,
               talkSeconds: answered ? talk : 0, people: people.slice(0, 6), legs: legs.length });
  });
  out.sort(function (a, b) {
    return (a.callDate + ' ' + (a.callStart || '')) < (b.callDate + ' ' + (b.callStart || '')) ? -1 : 1;
  });
  return out;
}

/**
 * CLR-2: search the raw tabs for the dates the per-call records lack. Sets
 * out.rawCalls (newest first) and out.meta.raw:
 *   { available, dates: [searched], unreached: [not reached in the budget],
 *     reason: 'not-configured' | '' }.
 * A date is searched for a direction only when that table has NO row at all
 * for it (`cov`, from clNeonCoverage_ or the tab copies), so a raw call can
 * never repeat a record already listed. Each tab is
 * first read three columns wide (caller, caller name, callee); only a tab
 * that names the number is read in full.
 */
function callerLookupRawSection_(out, digits, rawCtx, cov) {
  cov = cov || {};
  out.rawCalls = [];
  out.meta.raw = { available: false, dates: [], unreached: [], reason: '' };
  if (!rawCtx) { out.meta.raw.reason = 'not-configured'; return; }
  out.meta.raw.available = true;
  try {
    var forms = clRawDigitForms_(digits);
    var t0 = Date.now();
    var C = CL_RAW_COL_;
    // Which directions the records lack for a date; null outside the span the
    // coverage answers for. An unread table (null set) is never "lacks".
    var wantFor = function (iso) {
      if (!iso || !cov.knownFrom || iso < cov.knownFrom || iso > cov.knownTo) return null;
      return { inbound: !!(cov.inboundDates && !cov.inboundDates[iso]),
               outbound: !!(cov.outboundDates && !cov.outboundDates[iso]) };
    };
    var todo = [];
    rawCtx.held.forEach(function (iso) {
      var want = wantFor(iso);
      if (want && (want.inbound || want.outbound)) todo.push({ iso: iso });
    });
    todo.slice(CL_RAW_MAX_TABS_).forEach(function (x) { out.meta.raw.unreached.push(x.iso); });
    todo = todo.slice(0, CL_RAW_MAX_TABS_);
    for (var i = 0; i < todo.length; i++) {
      if (Date.now() - t0 > CL_RAW_BUDGET_MS_) { out.meta.raw.unreached.push(todo[i].iso); continue; }
      var sheet = rawCtx.ss.getSheetByName('Call_Legs_' + todo[i].iso);
      var last = sheet ? sheet.getLastRow() : 0;
      if (!sheet || last < 2 || sheet.getMaxColumns() <= C.CALLEE) { out.meta.raw.dates.push(todo[i].iso); continue; }
      var three = sheet.getRange(2, C.CALLER + 1, last - 1, C.CALLEE - C.CALLER + 1).getDisplayValues();
      var hit = false;
      for (var k = 0; k < three.length && !hit; k++) {
        var a = String(three[k][0] == null ? '' : three[k][0]).replace(/\D/g, '');
        var b = String(three[k][C.CALLEE - C.CALLER] == null ? '' : three[k][C.CALLEE - C.CALLER]).replace(/\D/g, '');
        if ((a.length >= 10 && forms[a]) || (b.length >= 10 && forms[b])) hit = true;
      }
      out.meta.raw.dates.push(todo[i].iso);
      if (!hit) continue;
      var width = Math.min(CL_RAW_WIDTH_, sheet.getMaxColumns());
      var grid = sheet.getRange(2, 1, last - 1, width).getDisplayValues();
      out.rawCalls = out.rawCalls.concat(clRawCallsFromGrid_(grid, forms, todo[i].iso, wantFor));
    }
    out.rawCalls.sort(function (x, y) {
      var kx = x.callDate + ' ' + (x.callStart || ''), ky = y.callDate + ' ' + (y.callStart || '');
      return kx < ky ? 1 : (kx > ky ? -1 : 0);
    });
    if (out.rawCalls.length > CALLER_LOOKUP_MAX_CALLS) {
      out.rawCalls = out.rawCalls.slice(0, CALLER_LOOKUP_MAX_CALLS);
      out.meta.raw.truncated = true;
    }
    out.meta.raw.dates.sort();
    out.meta.raw.unreached.sort();
  } catch (e) {
    Logger.log('Caller Lookup: the raw call tabs could not be searched (best-effort): ' + (e && e.message ? e.message : e));
    out.rawCalls = [];
    out.meta.raw = { available: false, dates: [], unreached: [], reason: 'failed' };
  }
}

/**
 * PURE (QF-1, owner 2026-10-28). Display order for a stored journey: within a
 * run of events sharing one `t`, queue events go first (8x8 can give a queue's
 * first ring a lower leg id than the queue, so a journey captured before the
 * fix lists the ring ahead of its queue). A stable partition -- nothing else
 * moves. The capture applies the same rule from now on
 * (cdr-import/inboundCalls.js::icQueueFirstWithinSecond_); both shapers below
 * run it, so Caller Lookup, the path drill and their sheet fallbacks agree.
 */
function clQueueFirstWithinSecond_(events) {
  var out = [];
  for (var i = 0; i < (events || []).length; ) {
    var j = i;
    while (j < events.length && events[j] && events[i] && events[j].t === events[i].t) j++;
    if (j === i) j = i + 1;
    var run = events.slice(i, j);
    run.filter(function (e) { return e && e.kind === 'queue'; }).forEach(function (e) { out.push(e); });
    run.filter(function (e) { return !(e && e.kind === 'queue'); }).forEach(function (e) { out.push(e); });
    i = j;
  }
  return out;
}

/**
 * Normalizes one to_jsonb row for the client: drops the hash + write
 * timestamp (the client has no use for either), parses the journey JSON
 * string to an array (null when absent / unparseable -- the client then
 * falls back to the entry->final summary).
 */
function callerLookupShapeCall_(r) {
  let journey = null;
  if (r.journey) {
    try {
      const arr = JSON.parse(r.journey);
      if (Array.isArray(arr) && arr.length) journey = clQueueFirstWithinSecond_(arr);
    } catch (e) { /* summary fallback */ }
  }
  return {
    callDate:        r.call_date || null,
    callStart:       r.call_start || null,
    callId:          r.call_id || null,
    disposition:     r.disposition || null,
    abandonStage:    r.abandon_stage || null,
    abandonedOnHold: !!r.abandoned_on_hold,
    holdSeconds:     Number(r.hold_seconds) || 0,
    waitSeconds:     r.wait_seconds == null ? null : (Number(r.wait_seconds) || 0),
    entryQueue:      r.entry_queue || null,
    isInternal:      !!r.is_internal,
    // CNH-7: an employee placed this call and handed it to a colleague -- not a
    // call the customer placed, and not an internal request either.
    handOver:        isPlacedHandOverRow_(r),
    relatedCallId:   r.related_call_id || null,
    // NULL means 'inbound': every row written before Step 4 linked an inbound
    // call, so the client must not read a missing value as "unknown".
    relatedCallKind: String(r.related_call_kind || 'inbound').toLowerCase(),
    originAgent:     r.origin_agent || null,
    originDept:      r.origin_dept || null,
    finalQueue:      r.final_queue || null,
    finalDept:       r.final_dept || null,
    numQueues:       Number(r.num_queues) || 0,
    numTransfers:    Number(r.num_transfers) || 0,
    // CNH-1: never on trust -- a hand-over row the #104 repair has not reached
    // holds the CALLER's own number here (Util.gs::dialInShown_).
    dialIn:          dialInShown_(r.dial_in_number, r.caller_hash),
    insurer:         r.insurer || null,
    journey:         journey,
    // EXC-2 (#81): a call on an exception day is MARKED, never hidden (absent otherwise).
    exceptionDay:    clExceptionMark_(r.call_date),
  };
}

/** EXC-2: the exception-day mark for a call date (undefined when none, or Util.gs is not loaded). */
function clExceptionMark_(iso) {
  if (typeof exceptionDayMark_ !== 'function') return undefined;
  return exceptionDayMark_(String(iso || '').slice(0, 10)) || undefined;
}

/**
 * Normalizes one outbound_calls to_jsonb row for the client (drops the hash
 * + write timestamp; journey JSON string -> array or null).
 */
function callerLookupShapeOutbound_(r) {
  let journey = null;
  if (r.journey) {
    try {
      const arr = JSON.parse(r.journey);
      if (Array.isArray(arr) && arr.length) journey = clQueueFirstWithinSecond_(arr);
    } catch (e) { /* no journey */ }
  }
  return {
    callDate:    r.call_date || null,
    callStart:   r.call_start || null,
    callId:      r.call_id || null,
    agentName:   r.agent_name || null,
    agentExt:    r.agent_ext || null,
    department:  r.department || null,
    connected:   !!r.connected,
    talkSeconds: Number(r.talk_seconds) || 0,
    ringSeconds: r.ring_seconds == null ? null : (Number(r.ring_seconds) || 0),
    attempts:    Number(r.attempts) || 1,
    journey:     journey,
    exceptionDay: clExceptionMark_(r.call_date),   // EXC-2 (#81)
  };
}

/**
 * PURE. Folds the raw call_history_phones rows (one per (date, agent,
 * list_type)) into one entry per (date, agent): dialed count from the TOTAL
 * list, answered/missed split from the other two (total is a superset --
 * never summed), talk seconds from the answered list's duration. Ascending
 * date order (matches the call lists).
 */
function callerLookupShapeHistory_(rows) {
  const byKey = {};
  (rows || []).forEach(function (r) {
    const key = (r.call_date || '') + '|' + (r.agent_name || '');
    const e = byKey[key] || (byKey[key] = {
      callDate: r.call_date || null, department: r.department || null,
      agentName: r.agent_name || null, dialed: 0, answered: 0, missed: 0, talkSeconds: 0,
    });
    const occ = Number(r.occurrences) || 0;
    const dur = Number(r.duration_sec) || 0;
    if (r.list_type === 'ob_ext_list_total') { e.dialed += occ; }
    else if (r.list_type === 'ob_ext_list_answered') { e.answered += occ; e.talkSeconds += dur; }
    else if (r.list_type === 'ob_ext_list_missed') { e.missed += occ; }
  });
  return Object.keys(byKey).sort().map(function (k) { return byKey[k]; });
}

/**
 * PURE. Candidate normalized forms for an entered number. The pipeline
 * stores numbers as delivered by the CDR -- US numbers carry the leading
 * country code -- so a 10-digit local entry also tries "+1"-prefixed.
 */
function callerLookupHashCandidates_(digits) {
  const out = ['+' + digits];
  if (digits.length === 10) out.push('+1' + digits);
  return out;
}

/**
 * HMAC-SHA256 hex of the normalized number. Must stay byte-identical to
 * cdr-import's cdrHashPhone_ (neonWrite.js) -- same signed-byte-to-hex
 * rebuild -- so the lookup hash matches what the pipeline wrote.
 */
function callerLookupHashPhone_(normalized, secret) {
  const bytes = Utilities.computeHmacSha256Signature(normalized, secret);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
