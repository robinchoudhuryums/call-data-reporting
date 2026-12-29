// ============================================================================
// insuranceNumbers.js — label phone-number aggregations by insurer
// ----------------------------------------------------------------------------
// WHY: call_history_phones stores only the HMAC HASH of each phone number
// (PHI protection — raw numbers never reach Neon). But HMAC is deterministic,
// so the SAME number always produces the SAME hash, and you can already
// aggregate calls by number via GROUP BY phone_hash. What's missing is a
// LABEL for the numbers you care about.
//
// Insurance company numbers are NOT PHI (published business lines), so we can
// keep them in cleartext in the sheet, hash each one with the SAME secret the
// import uses, and store a small {phone_hash -> insurance_name} reference
// table in Neon. Joining that against call_history_phones gives labeled call
// counts — with zero raw customer PHI stored anywhere.
//
// SOURCE: the insurance block in the "DO NOT EDIT!" sheet — one COLUMN per
// insurer (header row = insurer name, rows below = that insurer's known
// numbers in +1XXXXXXXXXX form). Adjust the column range below if it moves.
//
// TWO directions:
//   - OUTBOUND ("how often we called Aetna"): call_history_phones (the
//     ob_ext_list_* phone lists) -> logInsuranceCallCounts below.
//   - INBOUND ("how often Aetna called us"): the per-call inbound_calls table
//     written by cdr-import/inboundCalls.js (one row per distinct inbound
//     call, with disposition + abandon-on-hold + dial-in + queue journey) ->
//     logInboundInsuranceCounts below. Both join the SAME insurance_numbers
//     reference table on the deterministic caller hash.
//
// Reuses (same cdr-report project): getNeonConn() + getHmacSecret() +
// hashPhone() from dbHistorical.js. hashPhone() is byte-identical to the
// import's cdrHashPhone_ (neonWrite.js), so the hashes match.
// ============================================================================

// Insurance reference block in "DO NOT EDIT!" (1-indexed columns).
// Currently cols X (24) .. AG (33): header row = insurer name, rows below =
// that insurer's phone numbers. Set END < START to disable the reader.
var INSURANCE_BLOCK_START_COL = 24;   // column X
var INSURANCE_BLOCK_END_COL   = 33;   // column AG
var INSURANCE_HEADER_ROW      = 1;
var INSURANCE_DATA_START_ROW  = 2;
var INSURANCE_DEPT_FIRST_COL  = 6;    // column F: where the department block starts (INV-11)

/**
 * PURE (RST-2, owner 2026-12-29). Where the insurance block starts, from the
 * header row: the first filled header after the blank column that ends the
 * department block. A department column inserted before the block pushes it
 * right, and the fixed column number then read a department's names as an
 * insurer's numbers. The block's WIDTH stays the constants'. Falls back to the
 * constant when the row has no such shape. `headers` is 0-indexed from column A.
 */
function insuranceBlockStart_(headers) {
  var filled = function (i) { return String(headers[i] == null ? '' : headers[i]).trim() !== ''; };
  var i = INSURANCE_DEPT_FIRST_COL - 1;
  if (!filled(i)) return INSURANCE_BLOCK_START_COL;   // no department block to measure from
  while (i < headers.length && filled(i)) i++;        // the departments
  while (i < headers.length && !filled(i)) i++;       // the blank gap
  return i < headers.length ? i + 1 : INSURANCE_BLOCK_START_COL;
}

/**
 * Reads the insurance block and returns [{ insurance, number }] where
 * `number` is normalized to "+<digits>" (the same contiguous E.164-ish form
 * the CDR phone parser hashes, so the hashes line up). Numbers are
 * normalized by stripping everything but digits and re-adding a single
 * leading "+", so "+1 (800) 633-4227", "18006334227", and "+18006334227"
 * all canonicalize to "+18006334227". Numbers must include the country code
 * (the 1) to match the call-side hashes. Reads DISPLAY values so a cell
 * Sheets parsed as a number (dropping the +) is still recovered.
 */
function readInsuranceNumberRows_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('DO NOT EDIT!');
  if (!sheet) { Logger.log('readInsuranceNumberRows_: "DO NOT EDIT!" not found.'); return []; }
  var startCol = INSURANCE_BLOCK_START_COL, endCol = INSURANCE_BLOCK_END_COL;
  if (endCol < startCol) return [];
  var lastRow = sheet.getLastRow();
  if (lastRow < INSURANCE_DATA_START_ROW) return [];
  var headerRow = sheet.getRange(INSURANCE_HEADER_ROW, 1, 1, sheet.getLastColumn()).getDisplayValues()[0];
  var found = insuranceBlockStart_(headerRow);
  if (found !== startCol) {
    Logger.log('readInsuranceNumberRows_: the insurance block now starts at column %s (was %s) -- reading it there.', found, startCol);
    startCol = found;
  }
  var numCols = Math.min(INSURANCE_BLOCK_END_COL - INSURANCE_BLOCK_START_COL + 1, sheet.getMaxColumns() - startCol + 1);
  if (numCols < 1) return [];

  var headers = sheet.getRange(INSURANCE_HEADER_ROW, startCol, 1, numCols).getDisplayValues()[0];
  var data = sheet.getRange(INSURANCE_DATA_START_ROW, startCol,
                            lastRow - INSURANCE_DATA_START_ROW + 1, numCols).getDisplayValues();

  var out = [];
  for (var c = 0; c < numCols; c++) {
    var name = String(headers[c] || '').trim();
    if (!name) continue;                       // empty column = no insurer
    for (var r = 0; r < data.length; r++) {
      var raw = String(data[r][c] || '').trim();
      if (!raw) continue;
      var digits = raw.replace(/\D/g, '');      // strip +, spaces, dashes, parens
      if (digits.length < 10) continue;         // too short to be a real number
      // REP-7: a 10-digit entry is missing the US country code -- the
      // call-side hashes are built from "+1XXXXXXXXXX", so "+XXXXXXXXXX"
      // could never match and the insurer stayed "(unlabeled)" with no
      // signal. Normalize instead of silently accepting.
      if (digits.length === 10) {
        Logger.log('readInsuranceNumberRows_: normalized 10-digit "%s" (%s) to +1%s', raw, name, digits);
        digits = '1' + digits;
      }
      out.push({ insurance: name, number: '+' + digits });
    }
  }
  return out;
}

/**
 * EDITOR-RUN. Hashes every insurance number from the sheet and (re)builds the
 * Neon `insurance_numbers` reference table {phone_hash -> insurance_name}.
 * Full replace each run (the table is tiny + curated), so removals in the
 * sheet propagate. Stores ONLY the hash + label — never the raw number.
 *
 * Run from the Apps Script editor after editing the insurance block; the
 * dashboard's labeled aggregation picks it up immediately.
 */
function syncInsuranceNumbersToNeon() {
  var secret = getHmacSecret();
  if (!secret) { Logger.log('syncInsuranceNumbersToNeon: HMAC_SECRET not set — aborting.'); return; }

  var rows = readInsuranceNumberRows_();
  if (!rows.length) {
    Logger.log('syncInsuranceNumbersToNeon: no insurance numbers found in DO NOT EDIT! cols %s..%s.',
               INSURANCE_BLOCK_START_COL, INSURANCE_BLOCK_END_COL);
    return;
  }

  // Hash + dedupe by hash. If the same number is listed under two insurers,
  // last one wins (and we log the collision so it can be cleaned up).
  var byHash = {};
  var collisions = 0;
  rows.forEach(function (r) {
    var h = hashPhone(r.number);                // dbHistorical.js — matches the import's hash
    if (!h) return;
    if (byHash[h] && byHash[h] !== r.insurance) collisions++;
    byHash[h] = r.insurance;
  });
  var hashes = Object.keys(byHash);

  var conn = getNeonConn();
  try {
    // F54 (broad-scan 2026-11-10): the CREATE runs in AUTOCOMMIT, before the
    // transaction opens -- write-discipline rule 6 (docs/neon-layer.md). Run
    // inside it, the DDL took its catalog lock for the whole replace and a
    // rollback of a failed sync undid the table's creation along with the rows.
    var ddl = conn.createStatement();
    ddl.execute(
      'CREATE TABLE IF NOT EXISTS insurance_numbers (' +
      'phone_hash text PRIMARY KEY, ' +
      'insurance_name text NOT NULL, ' +
      'updated_at timestamptz NOT NULL DEFAULT now())');
    ddl.close();

    conn.setAutoCommit(false);   // inside the try, so a throw here still reaches the finally's close()
    var del = conn.createStatement();
    del.execute('DELETE FROM insurance_numbers');   // full curated replace
    del.close();

    // insurance_name is admin-entered free text -> parameterized (the hash
    // is hex, but the name must be bound, not inlined).
    var ins = conn.prepareStatement(
      'INSERT INTO insurance_numbers (phone_hash, insurance_name) VALUES (?, ?)');
    for (var i = 0; i < hashes.length; i++) {
      ins.setString(1, hashes[i]);
      ins.setString(2, byHash[hashes[i]]);
      ins.execute();
    }
    ins.close();
    conn.commit();
    Logger.log('syncInsuranceNumbersToNeon: synced %s distinct insurance numbers (%s sheet entries, %s hash collisions).',
               hashes.length, rows.length, collisions);
  } catch (e) {
    try { conn.rollback(); } catch (re) {}
    Logger.log('syncInsuranceNumbersToNeon failed: %s', e && e.message ? e.message : e);
    throw e;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * EDITOR-RUN convenience: logs labeled OUTBOUND-external call counts so you
 * can verify the join works. The canonical aggregation query (use this in
 * any Neon client / future dashboard report):
 *
 *   SELECT COALESCE(i.insurance_name, '(unlabeled)') AS source,
 *          SUM(p.occurrences)                        AS calls,
 *          COUNT(DISTINCT p.phone_hash)              AS distinct_numbers
 *   FROM   call_history_phones p
 *   LEFT JOIN insurance_numbers i ON i.phone_hash = p.phone_hash
 *   WHERE  p.list_type = 'ob_ext_list_total'   -- avoid triple-counting the
 *                                              -- total/answered/missed lists
 *   GROUP BY 1
 *   ORDER BY calls DESC;
 *
 * Filter to insurance_name IS NOT NULL for just the labeled insurers; drop
 * the list_type filter + GROUP BY phone_hash for raw per-number counts.
 */
function logInsuranceCallCounts() {
  var conn = getNeonConn();
  try {
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery(
      "SELECT COALESCE(i.insurance_name, '(unlabeled)') AS source, " +
      "SUM(p.occurrences) AS calls, COUNT(DISTINCT p.phone_hash) AS nums " +
      "FROM call_history_phones p " +
      "LEFT JOIN insurance_numbers i ON i.phone_hash = p.phone_hash " +
      "WHERE p.list_type = 'ob_ext_list_total' " +
      "GROUP BY 1 ORDER BY calls DESC");
    Logger.log('=== Outbound-external call counts by source ===');
    var n = 0, bytes = 0;
    while (rs.next() && n < 100) {
      var c1 = rs.getString('source'), c2 = rs.getString('calls'), c3 = rs.getString('nums');
      bytes += String(c1).length + String(c2).length + String(c3).length;
      Logger.log('  %s: %s calls (%s distinct numbers)', c1, c2, c3);
      n++;
    }
    cdrNoteEgress_(bytes, 'insurance:outbound');
    rs.close(); stmt.close();
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * EDITOR-RUN convenience: logs labeled INBOUND call counts (one row per
 * distinct inbound call, from cdr-import's inbound_calls table). Canonical
 * aggregation query -- distinct calls, with disposition + on-hold-abandon
 * breakdown per insurer:
 *
 *   SELECT COALESCE(i.insurance_name, '(unlabeled)')                AS source,
 *          COUNT(*)                                                 AS inbound_calls,
 *          SUM((c.disposition = 'answered')::int)                   AS answered,
 *          SUM((c.disposition = 'abandoned')::int)                  AS abandoned,
 *          SUM(c.abandoned_on_hold::int)                            AS abandoned_on_hold
 *   FROM   inbound_calls c
 *   LEFT JOIN insurance_numbers i ON i.phone_hash = c.caller_hash
 *   WHERE  c.caller_hash IS NOT NULL          -- drop Anonymous callers
 *   GROUP BY 1
 *   ORDER BY inbound_calls DESC;
 *
 * Add `WHERE i.insurance_name IS NOT NULL` for just labeled insurers; group
 * by `c.dial_in_number` for marketing-line attribution; by `c.entry_queue`
 * for which department insurance hits.
 */
function logInboundInsuranceCounts() {
  var conn = getNeonConn();
  try {
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery(
      "SELECT COALESCE(i.insurance_name, '(unlabeled)') AS source, " +
      "COUNT(*) AS inbound_calls, " +
      "SUM((c.disposition = 'answered')::int) AS answered, " +
      "SUM((c.disposition = 'abandoned')::int) AS abandoned, " +
      "SUM(c.abandoned_on_hold::int) AS aboh " +
      "FROM inbound_calls c " +
      "LEFT JOIN insurance_numbers i ON i.phone_hash = c.caller_hash " +
      "WHERE c.caller_hash IS NOT NULL " +
      "GROUP BY 1 ORDER BY inbound_calls DESC");
    Logger.log('=== Inbound call counts by source (answered / abandoned / abandoned-on-hold) ===');
    var n = 0, bytes = 0;
    while (rs.next() && n < 100) {
      var v = [rs.getString('source'), rs.getString('inbound_calls'), rs.getString('answered'),
               rs.getString('abandoned'), rs.getString('aboh')];
      for (var vi = 0; vi < v.length; vi++) bytes += String(v[vi]).length;
      Logger.log('  %s: %s calls (%s answered, %s abandoned, %s abandoned-on-hold)',
                 v[0], v[1], v[2], v[3], v[4]);
      n++;
    }
    cdrNoteEgress_(bytes, 'insurance:inbound');
    rs.close(); stmt.close();
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}
