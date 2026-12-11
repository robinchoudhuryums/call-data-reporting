// ============================================================================
// neonWrite.gs — Phase 3 of DQE/QCD Neon migration
// ----------------------------------------------------------------------------
// Reusable Neon write functions called from both the live and bulk pipelines.
// On failure: logs the error and emails the configured alert address.
// Sheet writes always succeed regardless of Neon outcome — Neon is a mirror.
// ============================================================================

var NEON_WRITE_CONFIG = {
  alertEmail: 'robin.choudhury@universalmedsupply.com'
};

// Per-run memo for phone-number HMAC hashes (A2). Reset at the top of
// writeCDRRowsToNeon so it never accumulates across separate import runs
// on a warm instance. Avoids re-hashing the same recurring number
// thousands of times in one CDR mirror -- computeHmacSha256Signature is
// slow in Apps Script and the same outbound numbers recur heavily.
var CDR_HMAC_CACHE_ = {};

function getNeonConn_write() {
  var p   = PropertiesService.getScriptProperties();
  var host = p.getProperty('NEON_HOST');
  if (!host) { Logger.log('Neon: NEON_HOST not configured — skipping.'); return null; }
  // NO connect/socket/login timeout params here: Apps Script's JDBC service
  // REJECTS them outright -- "The following connection properties are
  // unsupported: connectTimeout,socketTimeout,loginTimeout" -- so adding them
  // made EVERY Neon connection fail instantly across all three projects
  // (shipped 2026-08-24, caught in production the next day). The hanging-connect
  // problem they were meant to bound is real but NOT solvable this way; bound
  // STATEMENTS with stmt.setQueryTimeout(seconds) instead, which the platform
  // does support. cross-file-pins.test.js fails if the params come back.
  var url = 'jdbc:postgresql://' + host + '/' + p.getProperty('NEON_DB');
  return Jdbc.getConnection(url, p.getProperty('NEON_USER'), p.getProperty('NEON_PASS'));
}

// Opens ONE write connection and probes it with a 5s SELECT 1, returning
// the SAME connection for the caller to write on (or null if Neon is
// unconfigured / unreachable). Replaces the old isNeonReachable_(), which
// opened a throwaway probe connection and THEN a second write connection
// -- two TLS+auth handshakes per writer (six per import run) against a
// free-tier instance that may be cold. Reusing the probed connection
// halves the handshake cost. Callers own closing the returned connection.
function getReachableNeonConn_() {
  var conn;
  try {
    conn = getNeonConn_write();
    if (!conn) return null;
    var stmt = conn.createStatement();
    stmt.setQueryTimeout(5);
    stmt.execute('SELECT 1');
    stmt.close();
    return conn;
  } catch (e) {
    Logger.log('Neon unreachable: ' + (e.message || e));
    if (conn) { try { conn.close(); } catch (ce) {} }
    return null;
  }
}

function notifyNeonWriteFailure(context, errMsg) {
  Logger.log('Neon write failed [' + context + ']: ' + errMsg);
  try {
    MailApp.sendEmail(
      NEON_WRITE_CONFIG.alertEmail,
      'Neon write failure: ' + context,
      'A Neon write step failed in ' + context + '.\n\n' +
      'Sheet pipeline was unaffected — Neon mirror is now out of sync ' +
      'and will need to be re-synced via the backfill scripts.\n\n' +
      'Error: ' + errMsg + '\n\nTime: ' + new Date()
    );
  } catch (mailErr) {
    Logger.log('Also failed to send alert email: ' + mailErr.message);
  }
}

// -- Helpers (inlined so they travel with INV-16 duplication) -----------------
function parseDateForNeon(str) {
  if (!str) return null;
  var s = String(str).trim();
  // I2-9: an ISO-shaped cell ("2026-05-19", or "2026-05-19 10:23:33" -- the
  // documented paste-old-rows / yyyy-mm-dd-number-format shapes) is returned
  // VERBATIM. It used to fall through to `new Date(s)`, which the platform
  // parses as UTC MIDNIGHT, so formatting it in the script TZ (Chicago) gave
  // the PREVIOUS day -- and every sheet-fed caller (the backfills, the
  // deferred mirror's tail match, the duplicate-merge repair, the Direct
  // backfill, the CSR repair/vet) then keyed the row one day early, where
  // ON CONFLICT DO UPDATE overwrote the WRONG date's row. Handled here so all
  // ~13 call sites are fixed at once. A 'T'-joined ISO instant
  // ("2026-05-19T15:00:00Z") is NOT matched: that is a UTC timestamp and the
  // TZ conversion below is the right thing for it.
  var iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s|$)/);
  if (iso) return iso[1] + '-' + iso[2] + '-' + iso[3];
  var m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) {
    // Batch 4: a BARE NUMBER ("45726", "45726.5") is a date SERIAL rendered by
    // a numeric number format, never a date string -- `new Date('45726')`
    // reads it as the YEAR 45726 and the format below returns a valid-looking
    // ISO that every sheet-fed caller would then key a row on. Refuse it; the
    // census counts such cells as unparsed (a serial-aware repair is the
    // remedy, not a guess).
    if (/^-?\d+(\.\d+)?$/.test(s)) return null;
    var d = new Date(s);
    if (isNaN(d.getTime())) return null;
    return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  var month = String(parseInt(m[1])).padStart(2, '0');
  var day   = String(parseInt(m[2])).padStart(2, '0');
  return m[3] + '-' + month + '-' + day;
}

function normalizeDuration(val) {
  if (val === null || val === undefined || val === '') return null;
  var s = String(val).trim();
  if (!s) return null;
  if (s.indexOf(':') !== -1) return s;
  var num = parseFloat(s);
  if (isNaN(num)) return null;
  var totalSec = Math.round(num * 86400);
  var h = Math.floor(totalSec / 3600);
  var mn = Math.floor((totalSec % 3600) / 60);
  var sec = totalSec % 60;
  return h + ':' + String(mn).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}

// IMP-6: Postgres rejects a multi-row INSERT ... ON CONFLICT DO UPDATE whose
// VALUES carry two rows with the same conflict key ("ON CONFLICT DO UPDATE
// command cannot affect row a second time"). Fresh daily builds emit unique
// keys, but SHEET-DERIVED callers -- the deferred Neon mirror
// (NeonMirror.js), re-mirrors of hand-pasted/duplicated history -- can pass
// duplicate rows, and ONE poison-pill date then throws on every retry
// (wedging the mirror queue with a failure email per 15-min run). Dedupe
// LAST-write-wins: the later row overwrites the earlier, matching both
// upsert intuition and the sheet's append order (a re-appended correction
// sits below the stale copy). Returns the input array untouched when no
// duplicates exist.
function neonDedupeByKey_(rows, label, keyFn) {
  var byKey = {};
  var order = [];
  for (var i = 0; i < rows.length; i++) {
    var k = keyFn(rows[i]);
    if (!(k in byKey)) order.push(k);
    byKey[k] = rows[i];
  }
  if (order.length === rows.length) return rows;
  Logger.log('%s: dropped %s duplicate-conflict-key row(s) (last-write-wins) '
    + 'so the multi-row upsert cannot throw "cannot affect row a second time".',
    label, rows.length - order.length);
  return order.map(function (k) { return byKey[k]; });
}

// IMP-5: authoritative per-date REPLACE support. The mirrors were
// upsert-only, so a force re-import whose rebuilt set is a SUBSET of the
// old one (agent renamed via alias, a corrected extra row removed) left
// PHANTOM rows in Neon forever -- with DQE_READ_SOURCE=neon the dashboard
// would show a split agent + double-counted totals for that date. Callers
// whose payload is provably the COMPLETE set for its date(s) -- the daily
// builds, the dup-guard re-mirror, the deferred per-date mirror -- pass
// { authoritative: true } and the writer DELETEs those dates inside the
// SAME transaction before inserting (rollback undoes both). So does the bulk
// archive (PIPE-1): dedupeAlreadyArchived_ drops WHOLE dates, so its payload
// is complete per date. Partial-set callers (the row-batched backfills) must
// NOT pass it.
function neonDistinctIsoDates_(rows, dateFn) {
  var seen = {};
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var iso = dateFn(rows[i]);
    if (iso && !seen[iso]) { seen[iso] = true; out.push(iso); }
  }
  return out;
}

function neonAuthoritativeDateDelete_(conn, table, isoDates) {
  if (!isoDates || !isoDates.length) return;
  var stmt = conn.prepareStatement('DELETE FROM ' + table + ' WHERE call_date IN ('
    + isoDates.map(function () { return '?::date'; }).join(',') + ')');
  for (var i = 0; i < isoDates.length; i++) stmt.setString(i + 1, isoDates[i]);
  stmt.execute();
  stmt.close();
  Logger.log('%s: authoritative replace for %s date(s): %s', table, isoDates.length, isoDates.join(', '));
}

// -- DQE writer --------------------------------------------------------------
// Per-EXECUTION memo for the Phase 1 queue_split column add (see below).
var DQE_QUEUE_SPLIT_COLUMN_READY_ = false;
// Batch 3: same memo for the two after-hours columns (AJ/AK).
var DQE_AFTER_HOURS_COLUMNS_READY_ = false;
// ── R38: inline-literal rendering for the daily writers ─────────────────────
//
// A bound parameter and an inline literal reach Postgres as the same typed
// value; only the transport differs, and the JDBC bind bridge is the
// dominant per-row cost in Apps Script (~50 ms per setXxx call: 152 CDR rows
// x 21 binds measured 2m47s on a Manual Export, 90 DQE rows x 35 binds
// 2m43s, while the inline phone-child and inbound/outbound paths took
// seconds). The three writers below now render each row as ONE inline
// tuple and pack tuples into statements by SIZE (NEON_INLINE_STMT_CHARS_,
// under the ~44 KB "Argument too large: sql" cap).
//
// Text goes through neonSqlLit_ as a DOLLAR-QUOTED literal ($nq$...$nq$):
// Postgres takes it byte-for-byte with no escape processing, so quotes,
// backslashes (JSON name lists) and standard_conforming_strings are all
// moot; a value containing the tag gets a longer tag. NUL is stripped
// (Postgres text cannot hold it; a bound NUL failed too). null/undefined
// render as NULL, which keeps every writer's existing null rule
// (empty slot -> NULL, normalizeDuration('') -> NULL, absent queue_split ->
// NULL). Ints via parseInt and doubles via Number fall to 0 where the bound
// code did `|| 0` -- strictly more tolerant than setInt, which threw on a
// string. Dates are regex-checked before entering the SQL.
//
// The one thing binds gave for free was immunity to the SQL-string size cap:
// a single pathological row (a huge comma-joined id list) that fits bound
// might not fit inline. neonInsertInline_ therefore keeps EACH writer's
// original bound-parameter code as a per-row fallback: a tuple that would
// not fit a statement on its own is written the old way, one row per
// statement, and the log line says how many took that path. Same
// transaction, same single commit.
var NEON_INLINE_STMT_CHARS_ = 30000;

// F5 (broad-scan 2026-09-09): a NON-FINITE numeric silently became 0.
// neonSqlInt_/neonSqlNum_ returned '0' for NaN/undefined and the bound
// fallback does the same via `row.x || 0`, so an upstream NaN count wrote a
// real, believable zero into Neon with nothing anywhere saying so -- the
// silent-degradation shape this repo surfaces everywhere else.
//
// It COUNTS rather than throws, deliberately. Throwing would fail the whole
// daily import over one bad cell, which is strictly worse than writing the 0
// the bound path has always written; and the written VALUE is unchanged, so
// inline == bound parity (pinned by the writer suites) still holds exactly.
// The count rides out on the log line every writer already prints.
//
// Known asymmetry, stated rather than hidden: the bound fallback's own
// `|| 0` coercions are not counted -- it runs only for a lone oversize tuple.
var NEON_COERCED_ = 0;

function neonSqlLit_(v) {
  if (v === null || v === undefined) return 'NULL';
  var s = String(v).replace(/\u0000/g, '');
  var tag = 'nq';
  // P-4 (broad-scan 2026-09-17): test against the value PLUS the closing '$'
  // -- a value that merely ENDS with '$nq' would otherwise render as
  // `$nq$...$nq$nq$` (a syntax error -> rollback + failure row).
  while ((s + '$').indexOf('$' + tag + '$') !== -1) tag += 'x';
  return '$' + tag + '$' + s + '$' + tag + '$';
}
// PIPE-4 (broad-scan 2026-10-01): an EMPTY cell is not a non-finite value --
// the CDR build deliberately writes '' for an agent with no outbound-external
// calls (QR), so every daily mirror used to report "N NON-FINITE value(s)" and
// the F5 signal could no longer show a real upstream NaN. A blank string still
// writes 0 (the value is unchanged); it just is not counted.
function neonSqlBlank_(v) { return typeof v === 'string' && v.trim() === ''; }
function neonSqlInt_(v) { var n = parseInt(v, 10); if (isFinite(n)) return String(n); if (!neonSqlBlank_(v)) NEON_COERCED_++; return '0'; }
function neonSqlNum_(v) { var n = Number(v);        if (isFinite(n)) return String(n); if (!neonSqlBlank_(v)) NEON_COERCED_++; return '0'; }
function neonSqlJson_(v) { return (v === null || v === undefined) ? 'NULL' : (neonSqlLit_(v) + '::jsonb'); }
function neonSqlDate_(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso))) throw new Error('neonSqlDate_: ISO date required, got "' + iso + '"');
  return "'" + iso + "'::date";
}

/**
 * Packs `rows` into inline INSERT statements (head + tuples + tail) under
 * the size cap; rows whose tuple cannot fit alone go through `boundFn(conn,
 * [row])`, the writer's original bound-param statement. Returns
 * { statements, fallback }. No commit here -- the caller commits once.
 */
function neonInsertInline_(conn, head, tail, rows, tupleFn, boundFn) {
  var cap = NEON_INLINE_STMT_CHARS_;
  NEON_COERCED_ = 0;                     // F5: per-call, reported in the note
  var stmt = conn.createStatement();
  var buf = [], chars = 0, statements = 0, fallback = 0;
  var flush = function () {
    if (!buf.length) return;
    stmt.execute(head + buf.join(',') + tail);
    statements++; buf = []; chars = 0;
  };
  for (var i = 0; i < rows.length; i++) {
    var t = tupleFn(rows[i]);
    if (t.length > cap) { flush(); boundFn(conn, [rows[i]]); fallback++; continue; }
    if (buf.length && chars + t.length + 1 > cap) flush();
    buf.push(t); chars += t.length + 1;
  }
  flush();
  stmt.close();
  return { statements: statements, fallback: fallback, coerced: NEON_COERCED_ };
}
function neonInlineNote_(res) {
  return ' (' + res.statements + ' statement(s)'
    + (res.fallback ? ', ' + res.fallback + ' oversize row(s) via bound params' : '')
    + (res.coerced ? ', ' + res.coerced + ' NON-FINITE value(s) written as 0 -- '
        + 'a count/duration arrived NaN or undefined; the figure is wrong at the '
        + 'source, not here' : '')
    + ')';
}

// R38: DQE statement head/tail (byte-identical to the former inline SQL) +
// the original bound-param statement, kept as neonInsertInline_'s per-row
// fallback, + the inline tuple renderer (same values, same order as the
// setters).
var DQE_INSERT_HEAD_ = 'INSERT INTO dqe_history (' +
      'month_year, call_date, agent_name, queue_extensions, ' +
      'total_unique, total_rung, total_missed, total_answered, ttt, att, ' +
      'slot_0800_0830, slot_0830_0900, slot_0900_0930, slot_0930_1000, slot_1000_1030, ' +
      'slot_1030_1100, slot_1100_1130, slot_1130_1200, slot_1200_1230, slot_1230_1300, ' +
      'slot_1300_1330, slot_1330_1400, slot_1400_1430, slot_1430_1500, slot_1500_1530, ' +
      'slot_1530_1600, slot_1600_1630, slot_1630_1700, slot_1700_1730, ' +
      'abandoned_parent_ids, abandoned_missed_ids, abandoned_missed_times, ' +
      'avg_abd_wait, csr_avg_abd_wait, queue_split, after_hours_answered, after_hours_ttt' +
      ') VALUES ';
var DQE_INSERT_TAIL_ = ' ON CONFLICT ON CONSTRAINT uq_dqe_history DO UPDATE SET ' +
      'month_year = EXCLUDED.month_year, ' +
      'queue_extensions = EXCLUDED.queue_extensions, ' +
      'total_unique = EXCLUDED.total_unique, ' +
      'total_rung = EXCLUDED.total_rung, ' +
      'total_missed = EXCLUDED.total_missed, ' +
      'total_answered = EXCLUDED.total_answered, ' +
      'ttt = EXCLUDED.ttt, att = EXCLUDED.att, ' +
      'slot_0800_0830 = EXCLUDED.slot_0800_0830, slot_0830_0900 = EXCLUDED.slot_0830_0900, ' +
      'slot_0900_0930 = EXCLUDED.slot_0900_0930, slot_0930_1000 = EXCLUDED.slot_0930_1000, ' +
      'slot_1000_1030 = EXCLUDED.slot_1000_1030, slot_1030_1100 = EXCLUDED.slot_1030_1100, ' +
      'slot_1100_1130 = EXCLUDED.slot_1100_1130, slot_1130_1200 = EXCLUDED.slot_1130_1200, ' +
      'slot_1200_1230 = EXCLUDED.slot_1200_1230, slot_1230_1300 = EXCLUDED.slot_1230_1300, ' +
      'slot_1300_1330 = EXCLUDED.slot_1300_1330, slot_1330_1400 = EXCLUDED.slot_1330_1400, ' +
      'slot_1400_1430 = EXCLUDED.slot_1400_1430, slot_1430_1500 = EXCLUDED.slot_1430_1500, ' +
      'slot_1500_1530 = EXCLUDED.slot_1500_1530, slot_1530_1600 = EXCLUDED.slot_1530_1600, ' +
      'slot_1600_1630 = EXCLUDED.slot_1600_1630, slot_1630_1700 = EXCLUDED.slot_1630_1700, ' +
      'slot_1700_1730 = EXCLUDED.slot_1700_1730, ' +
      'abandoned_parent_ids = EXCLUDED.abandoned_parent_ids, ' +
      'abandoned_missed_ids = EXCLUDED.abandoned_missed_ids, ' +
      'abandoned_missed_times = EXCLUDED.abandoned_missed_times, ' +
      'avg_abd_wait = EXCLUDED.avg_abd_wait, ' +
      'csr_avg_abd_wait = EXCLUDED.csr_avg_abd_wait, ' +
      // COALESCE, not a plain overwrite: a NON-authoritative upsert of a
      // sheet row that predates Phase 1 sends NULL here and must not erase a
      // queue_split a later build mirrored. A build that genuinely has no
      // split emits '{}', never NULL. F10 (broad-scan 2026-10-14): every
      // CURRENT caller of this writer passes `authoritative` -- the date is
      // DELETED first, so there is no stored row to keep and the sheet's
      // blank lands as NULL (the sheet is the source of truth). The live
      // keep-the-stored-value path is cdr-report's row-batched
      // backfillDQEHistoryUpsert, which carries its own COALESCE.
      'queue_split = COALESCE(EXCLUDED.queue_split, dqe_history.queue_split), ' +
      // Batch 3: the same COALESCE rule for the after-hours pair -- on a
      // non-authoritative upsert a sheet narrower than 37 sends NULL and must
      // not erase a value a later build wrote (moot under `authoritative`,
      // F10 above). A build always emits numbers (0 when nothing happened).
      'after_hours_answered = COALESCE(EXCLUDED.after_hours_answered, dqe_history.after_hours_answered), ' +
      'after_hours_ttt = COALESCE(EXCLUDED.after_hours_ttt, dqe_history.after_hours_ttt)';

// Batch 3: the two after-hours params bind as STRINGS through NULLIF(?, '')::int
// (the house pattern for nullable typed columns -- no JDBC setNull/setObject),
// so a missing value is NULL and a present one is cast by Postgres.
var DQE_BOUND_PLACEHOLDER_ROW_ = '(' + new Array(35).fill('?').join(',') + ",NULLIF(?, '')::int,NULLIF(?, '')::int)";
function neonSqlIntOrNull_(v) { return (v === null || v === undefined || v === '') ? 'NULL' : neonSqlInt_(v); }
function neonBindIntOrNull_(v) { return (v === null || v === undefined || v === '') ? null : String(parseInt(v, 10) || 0); }

function dqeBoundInsert_(conn, chunk) {
  var placeholderRow = DQE_BOUND_PLACEHOLDER_ROW_;
  var stmt = conn.prepareStatement(DQE_INSERT_HEAD_ + chunk.map(function () { return placeholderRow; }).join(',') + DQE_INSERT_TAIL_);
  var p = 1;
  for (var b = 0; b < chunk.length; b++) {
    var row = chunk[b];
    stmt.setString(p++, row.monthYear);
    stmt.setString(p++, parseDateForNeon(row.callDate));
    stmt.setString(p++, row.agentName);
    stmt.setString(p++, row.queueExtensions);
    stmt.setInt(p++,    row.totalUnique || 0);
    stmt.setInt(p++,    row.totalRung || 0);
    stmt.setInt(p++,    row.totalMissed || 0);
    stmt.setInt(p++,    row.totalAnswered || 0);
    stmt.setString(p++, row.ttt);
    stmt.setString(p++, row.att);
    for (var s = 0; s < 19; s++) {
      stmt.setString(p++, (row.slots && row.slots[s]) || null);
    }
    stmt.setString(p++, row.abParentIds);
    stmt.setString(p++, row.abMissedIds);
    stmt.setString(p++, row.abMissedTimes);
    stmt.setString(p++, normalizeDuration(row.avgAbdWait));
    stmt.setString(p++, normalizeDuration(row.csrAvgAbdWait));
    // Sub-queue Phase 1. NULL rather than '' for a row with no split (a
    // pre-Phase-1 sheet row, or an INV-23 queue sentinel), so "never
    // computed" is distinguishable in SQL from "computed, came out empty"
    // -- which is '{}'. A partial-set caller that omits the field writes
    // NULL and the ON CONFLICT update above would then blank an existing
    // value, so callers must carry it; the row builders all do.
    stmt.setString(p++, row.queueSplit ? String(row.queueSplit) : null);
    stmt.setString(p++, neonBindIntOrNull_(row.afterHoursAnswered));   // Batch 3 (AJ)
    stmt.setString(p++, neonBindIntOrNull_(row.afterHoursTtt));        // Batch 3 (AK)
  }

  stmt.execute();
  stmt.close();
}

function dqeInlineTuple_(row) {
  var vals = [
    neonSqlLit_(row.monthYear),
    neonSqlLit_(parseDateForNeon(row.callDate)),
    neonSqlLit_(row.agentName),
    neonSqlLit_(row.queueExtensions),
    neonSqlInt_(row.totalUnique || 0),
    neonSqlInt_(row.totalRung || 0),
    neonSqlInt_(row.totalMissed || 0),
    neonSqlInt_(row.totalAnswered || 0),
    neonSqlLit_(row.ttt),
    neonSqlLit_(row.att),
  ];
  for (var s = 0; s < 19; s++) vals.push(neonSqlLit_((row.slots && row.slots[s]) || null));
  vals.push(
    neonSqlLit_(row.abParentIds),
    neonSqlLit_(row.abMissedIds),
    neonSqlLit_(row.abMissedTimes),
    neonSqlLit_(normalizeDuration(row.avgAbdWait)),
    neonSqlLit_(normalizeDuration(row.csrAvgAbdWait)),
    neonSqlLit_(row.queueSplit ? String(row.queueSplit) : null),
    neonSqlIntOrNull_(row.afterHoursAnswered),   // Batch 3 (AJ)
    neonSqlIntOrNull_(row.afterHoursTtt));       // Batch 3 (AK)
  return '(' + vals.join(',') + ')';
}

function writeDQERowsToNeon(rows, opts) {
  if (!rows || !rows.length) return { inserted: 0, skipped: 0 };
  // IMP-6: uq_dqe_history is (call_date, agent_name). Key on the SAME
  // normalized date the bind below sends so duplicates collide as the DB
  // would see them.
  rows = neonDedupeByKey_(rows, 'writeDQERowsToNeon', function (r) {
    return parseDateForNeon(r.callDate) + '\u0001' + r.agentName;
  });
  var conn = getReachableNeonConn_();
  if (!conn) {
    Logger.log('writeDQERowsToNeon: Neon unreachable — skipping %s rows.', rows.length);
    return { inserted: 0, skipped: rows.length };
  }
  try {
    // Sub-queue Phase 1: self-upgrade a pre-Phase-1 dqe_history in place, the
    // same idempotent pattern inbound_calls uses. Memoized so the DDL costs one
    // statement per execution, not one per write call. P-9 (broad-scan
    // 2026-09-17): it runs in AUTOCOMMIT, BEFORE the transaction opens --
    // `ADD COLUMN IF NOT EXISTS` takes ACCESS EXCLUSIVE even when the column
    // exists, and inside the transaction that lock rode to COMMIT, queueing
    // every DQE_READ_SOURCE=neon dashboard read behind the whole mirror.
    if (!DQE_QUEUE_SPLIT_COLUMN_READY_) {
      var ddl = conn.createStatement();
      ddl.execute('ALTER TABLE dqe_history ADD COLUMN IF NOT EXISTS queue_split text');
      ddl.close();
      DQE_QUEUE_SPLIT_COLUMN_READY_ = true;
    }
    // Batch 3: the after-hours pair, same idempotent self-upgrade.
    if (!DQE_AFTER_HOURS_COLUMNS_READY_) {
      var ddl2 = conn.createStatement();
      ddl2.execute('ALTER TABLE dqe_history ADD COLUMN IF NOT EXISTS after_hours_answered integer');
      ddl2.execute('ALTER TABLE dqe_history ADD COLUMN IF NOT EXISTS after_hours_ttt integer');
      ddl2.close();
      DQE_AFTER_HOURS_COLUMNS_READY_ = true;
    }
    conn.setAutoCommit(false);   // P-9: the transaction opens AFTER the DDL
    // IMP-5: authoritative per-date replace (see neonAuthoritativeDateDelete_).
    if (opts && opts.authoritative) {
      neonAuthoritativeDateDelete_(conn, 'dqe_history',
        neonDistinctIsoDates_(rows, function (r) { return parseDateForNeon(r.callDate); }));
    }
    // F-21: chunk the multi-row INSERT. One statement for the whole batch
    // was fine on the daily path (~250 rows) but the bulk-archive path can
    // pass many dates at once -- past ~35 dates the SQL string blows the
    // Apps Script JDBC statement cap ("Argument too large: sql", the same
    // failure inbound hit), and ~1.9k rows breach Postgres's 65,535
    // bind-param cap (34 params/row). 400 rows/chunk stays comfortably
    // under both. Still ONE commit after all chunks (Neon write
    // discipline: batch inserts, commit once).
    // R38: inline-literal tuples packed by size; the bound-param statement
    // survives as the per-row fallback for an oversize tuple (see
    // neonInsertInline_). ONE commit after all statements, as before.
    var inlineRes = neonInsertInline_(conn, DQE_INSERT_HEAD_, DQE_INSERT_TAIL_, rows, dqeInlineTuple_, dqeBoundInsert_);
    conn.commit();

    Logger.log('writeDQERowsToNeon: wrote ' + rows.length + ' rows' + neonInlineNote_(inlineRes) + '.');
    return { inserted: rows.length };

  } catch (e) {
    try { conn.rollback(); } catch (re) {}
    throw e;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

// -- QCD writer --------------------------------------------------------------
// R38: QCD statement head/tail (byte-identical to the former inline SQL) +
// the original bound-param statement, kept as neonInsertInline_'s per-row
// fallback, + the inline tuple renderer (same values, same order as the
// setters).
var QCD_INSERT_HEAD_ = 'INSERT INTO qcd_history (' +
      'month_year, week, call_date, call_queue, call_source, ' +
      'total_calls, total_answered, abandoned, longest_wait, avg_answer, ' +
      'abandoned_pct, violations' +
      ') VALUES ';
var QCD_INSERT_TAIL_ = ' ON CONFLICT ON CONSTRAINT uq_qcd_history DO UPDATE SET ' +
      'month_year = EXCLUDED.month_year, ' +
      'week = EXCLUDED.week, ' +
      'total_calls = EXCLUDED.total_calls, ' +
      'total_answered = EXCLUDED.total_answered, ' +
      'abandoned = EXCLUDED.abandoned, ' +
      'longest_wait = EXCLUDED.longest_wait, ' +
      'avg_answer = EXCLUDED.avg_answer, ' +
      'abandoned_pct = EXCLUDED.abandoned_pct, ' +
      'violations = EXCLUDED.violations';

function qcdBoundInsert_(conn, chunk) {
  var placeholderRow = '(' + new Array(12).fill('?').join(',') + ')';
  var stmt = conn.prepareStatement(QCD_INSERT_HEAD_ + chunk.map(function () { return placeholderRow; }).join(',') + QCD_INSERT_TAIL_);
  var p = 1;
  for (var b = 0; b < chunk.length; b++) {
    var row = chunk[b];
    stmt.setString(p++, row.monthYear);
    stmt.setString(p++, row.week);
    stmt.setString(p++, parseDateForNeon(row.callDate));
    stmt.setString(p++, row.callQueue);
    stmt.setString(p++, row.callSource);
    stmt.setInt(p++,    row.totalCalls || 0);
    stmt.setInt(p++,    row.totalAnswered || 0);
    stmt.setInt(p++,    row.abandoned || 0);
    stmt.setString(p++, normalizeDuration(row.longestWait));
    stmt.setString(p++, normalizeDuration(row.avgAnswer));
    stmt.setDouble(p++, row.abandonedPct || 0);
    stmt.setInt(p++,    row.violations || 0);
  }

  stmt.execute();
  stmt.close();
}

function qcdInlineTuple_(row) {
  return '(' + [
    neonSqlLit_(row.monthYear),
    neonSqlLit_(row.week),
    neonSqlLit_(parseDateForNeon(row.callDate)),
    neonSqlLit_(row.callQueue),
    neonSqlLit_(row.callSource),
    neonSqlInt_(row.totalCalls || 0),
    neonSqlInt_(row.totalAnswered || 0),
    neonSqlInt_(row.abandoned || 0),
    neonSqlLit_(normalizeDuration(row.longestWait)),
    neonSqlLit_(normalizeDuration(row.avgAnswer)),
    neonSqlNum_(row.abandonedPct || 0),
    neonSqlInt_(row.violations || 0),
  ].join(',') + ')';
}

function writeQCDRowsToNeon(rows, opts) {
  if (!rows || !rows.length) return { inserted: 0 };
  // IMP-6: uq_qcd_history is (call_date, call_queue, call_source).
  rows = neonDedupeByKey_(rows, 'writeQCDRowsToNeon', function (r) {
    return parseDateForNeon(r.callDate) + '\u0001' + r.callQueue + '\u0001' + r.callSource;
  });
  var conn = getReachableNeonConn_();
  if (!conn) {
    Logger.log('writeQCDRowsToNeon: Neon unreachable — skipping %s rows.', rows.length);
    return { inserted: 0, skipped: rows.length };
  }
  try {
    conn.setAutoCommit(false);   // PIPE-5: inside the try, so a throw here still reaches the finally's close()
    // IMP-5: authoritative per-date replace (see neonAuthoritativeDateDelete_).
    if (opts && opts.authoritative) {
      neonAuthoritativeDateDelete_(conn, 'qcd_history',
        neonDistinctIsoDates_(rows, function (r) { return parseDateForNeon(r.callDate); }));
    }
    // F-21: chunked like the DQE writer (12 params/row; the bulk-archive
    // path mirrors the whole accumulated Pending Archive in one call).
    // ONE commit after all chunks.
    // R38: inline-literal tuples packed by size; the bound-param statement
    // survives as the per-row fallback for an oversize tuple (see
    // neonInsertInline_). ONE commit after all statements, as before.
    var inlineRes = neonInsertInline_(conn, QCD_INSERT_HEAD_, QCD_INSERT_TAIL_, rows, qcdInlineTuple_, qcdBoundInsert_);
    conn.commit();

    Logger.log('writeQCDRowsToNeon: wrote ' + rows.length + ' rows' + neonInlineNote_(inlineRes) + '.');
    return { inserted: rows.length };

  } catch (e) {
    try { conn.rollback(); } catch (re) {}
    throw e;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}


// -- CDR writer (call_history_dept + call_history_phones) --------------------
// Mirrors CDR Historical Data rows to Neon. Handles the JSONB name-list
// fields and phone child-table inserts when HMAC_SECRET is available.
// Without HMAC_SECRET, writes the main metric columns but skips
// name-list JSONB and phone child rows (logs a warning).

// R38: CDR statement head/tail (byte-identical to the former inline SQL) +
// the original bound-param statement, kept as neonInsertInline_'s per-row
// fallback, + the inline tuple renderer (same values, same order as the
// setters).
var CDR_INSERT_HEAD_ = 'INSERT INTO call_history_dept (' +
      'call_date, department, agent_name, ' +
      'ob_total, ob_answered, ob_missed, ' +
      'ob_list_total_entries, ob_list_answered_entries, ob_list_missed_entries, ' +
      'ib_total, ib_answered, ib_missed, ' +
      'ib_answered_internal, ib_answered_external, ' +
      'ib_list_total_entries, ib_list_answered_entries, ib_list_missed_entries, ' +
      'ob_ext_total, ob_ext_answered, ob_ext_ttt_sec, ob_ext_att_sec' +
      ') VALUES ';
var CDR_INSERT_TAIL_ = ' ON CONFLICT ON CONSTRAINT uq_call_hist DO UPDATE SET ' +
      'ob_total = EXCLUDED.ob_total, ob_answered = EXCLUDED.ob_answered, ob_missed = EXCLUDED.ob_missed, ' +
      'ob_list_total_entries = EXCLUDED.ob_list_total_entries, ' +
      'ob_list_answered_entries = EXCLUDED.ob_list_answered_entries, ' +
      'ob_list_missed_entries = EXCLUDED.ob_list_missed_entries, ' +
      'ib_total = EXCLUDED.ib_total, ib_answered = EXCLUDED.ib_answered, ib_missed = EXCLUDED.ib_missed, ' +
      'ib_answered_internal = EXCLUDED.ib_answered_internal, ib_answered_external = EXCLUDED.ib_answered_external, ' +
      'ib_list_total_entries = EXCLUDED.ib_list_total_entries, ' +
      'ib_list_answered_entries = EXCLUDED.ib_list_answered_entries, ' +
      'ib_list_missed_entries = EXCLUDED.ib_list_missed_entries, ' +
      'ob_ext_total = EXCLUDED.ob_ext_total, ob_ext_answered = EXCLUDED.ob_ext_answered, ' +
      'ob_ext_ttt_sec = EXCLUDED.ob_ext_ttt_sec, ob_ext_att_sec = EXCLUDED.ob_ext_att_sec';

function cdrBoundInsert_(conn, chunk, hasHmac, hmacSecret) {
  var placeholderRow = '(?,?,?,?,?,?,?::jsonb,?::jsonb,?::jsonb,?,?,?,?,?,?::jsonb,?::jsonb,?::jsonb,?,?,?,?)';
  var stmt = conn.prepareStatement(CDR_INSERT_HEAD_ + chunk.map(function () { return placeholderRow; }).join(',') + CDR_INSERT_TAIL_);
  var p = 1;
  for (var i = 0; i < chunk.length; i++) {
    var row = chunk[i];
    stmt.setString(p++, row.callDate);
    stmt.setString(p++, row.dept);
    stmt.setString(p++, row.agentName);
    stmt.setInt(p++,    parseInt(row.obTotal)   || 0);
    stmt.setInt(p++,    parseInt(row.obAns)     || 0);
    stmt.setInt(p++,    parseInt(row.obMiss)    || 0);
    stmt.setString(p++, hasHmac ? cdrParseNameFieldJson_(row.obListTot,  false, hmacSecret) : null);
    stmt.setString(p++, hasHmac ? cdrParseNameFieldJson_(row.obListAns,  false, hmacSecret) : null);
    stmt.setString(p++, hasHmac ? cdrParseNameFieldJson_(row.obListMiss, false, hmacSecret) : null);
    stmt.setInt(p++,    parseInt(row.ibTotal)   || 0);
    stmt.setInt(p++,    parseInt(row.ibAns)     || 0);
    stmt.setInt(p++,    parseInt(row.ibMiss)    || 0);
    stmt.setInt(p++,    parseInt(row.ibAnsInt)  || 0);
    stmt.setInt(p++,    parseInt(row.ibAnsExt)  || 0);
    stmt.setString(p++, hasHmac ? cdrParseNameFieldJson_(row.ibListTot,  false, hmacSecret) : null);
    stmt.setString(p++, hasHmac ? cdrParseNameFieldJson_(row.ibListAns,  false, hmacSecret) : null);
    stmt.setString(p++, hasHmac ? cdrParseNameFieldJson_(row.ibListMiss, false, hmacSecret) : null);
    stmt.setInt(p++,    parseInt(row.obExtTotal) || 0);
    stmt.setInt(p++,    parseInt(row.obExtAns)   || 0);
    stmt.setInt(p++,    cdrTimeToSeconds_(row.obExtTTT));
    stmt.setInt(p++,    cdrTimeToSeconds_(row.obExtATT));
  }

  stmt.execute();
  stmt.close();
}

function cdrInlineTuple_(row, hasHmac, hmacSecret) {
  var j = function (v) { return neonSqlJson_(hasHmac ? cdrParseNameFieldJson_(v, false, hmacSecret) : null); };
  return '(' + [
    neonSqlLit_(row.callDate),
    neonSqlLit_(row.dept),
    neonSqlLit_(row.agentName),
    neonSqlInt_(row.obTotal),
    neonSqlInt_(row.obAns),
    neonSqlInt_(row.obMiss),
    j(row.obListTot), j(row.obListAns), j(row.obListMiss),
    neonSqlInt_(row.ibTotal),
    neonSqlInt_(row.ibAns),
    neonSqlInt_(row.ibMiss),
    neonSqlInt_(row.ibAnsInt),
    neonSqlInt_(row.ibAnsExt),
    j(row.ibListTot), j(row.ibListAns), j(row.ibListMiss),
    neonSqlInt_(row.obExtTotal),
    neonSqlInt_(row.obExtAns),
    String(cdrTimeToSeconds_(row.obExtTTT)),
    String(cdrTimeToSeconds_(row.obExtATT)),
  ].join(',') + ')';
}

function writeCDRRowsToNeon(rows, opts) {
  if (!rows || !rows.length) return { inserted: 0, skipped: 0, phones: 0 };
  // IMP-6: uq_call_hist is (call_date, department, agent_name). callDate is
  // bound raw below, so key on the raw value.
  rows = neonDedupeByKey_(rows, 'writeCDRRowsToNeon', function (r) {
    return r.callDate + '\u0001' + r.dept + '\u0001' + r.agentName;
  });
  // A2: reset the per-run phone-hash memo at the entry of the only
  // call tree that hashes phones, so it's bounded to this mirror call.
  CDR_HMAC_CACHE_ = {};

  var conn = getReachableNeonConn_();
  if (!conn) {
    Logger.log('writeCDRRowsToNeon: Neon unreachable — skipping %s rows.', rows.length);
    return { inserted: 0, skipped: rows.length, phones: 0 };
  }

  var hmacSecret = PropertiesService.getScriptProperties().getProperty('HMAC_SECRET');
  var hasHmac = !!hmacSecret;
  if (!hasHmac) {
    Logger.log('writeCDRRowsToNeon: HMAC_SECRET not set — name-list JSONB and phone child rows will be skipped.');
  }

  try {
    conn.setAutoCommit(false);   // PIPE-5: inside the try, so a throw here still reaches the finally's close()
    // P-6 (the IMP-5 pattern): authoritative per-date replace. Callers whose
    // payload is provably the COMPLETE CDR set for its date(s) -- the daily
    // inline mirror + the deferred per-date mirror -- pass
    // { authoritative: true }: the writer DELETEs those dates' PHONE CHILD
    // rows first (they hang off call_history_dept ids; a deleted parent
    // would otherwise strand its children as phantoms -- or refuse to
    // delete at all under a plain FK), then the call_history_dept parents,
    // inside the SAME transaction as the main insert. A shrinking force
    // re-import (agent consolidated under an alias, a corrected row
    // removed) can no longer leave phantom parent/child rows.
    // The bulk archive passes it too (PIPE-1: its date-level dedup leaves
    // complete dates); neonbackfill's row-batched backfill must NOT.
    // Known window: the main txn (delete + parent insert) commits before
    // the phone-child step runs its own txn -- a phone-insert failure
    // after that commit leaves the date's children absent until the
    // caller's retry (the throw already notifies / keeps the date queued).
    var keepPhones = false;   // PIPE-4 (below)
    if (opts && opts.authoritative) {
      var cdrIsoDates = neonDistinctIsoDates_(rows, function (r) {
        // All current callers pass ISO callDate already. (Since I2-9
        // parseDateForNeon returns an ISO input verbatim itself; the explicit
        // test here is kept as a belt-and-braces guard on the DELETE's dates.)
        var s = String(r.callDate == null ? '' : r.callDate).trim();
        return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : parseDateForNeon(s);
      });
      if (cdrIsoDates.length) {
        // PIPE-4 (broad-scan 2026-10-12, owner: the re-attach design). While
        // the phone mirror is OFF (R27, the default) nothing re-writes the
        // children, so the delete below permanently wiped a re-exported date's
        // Caller Lookup "earlier outbound" history -- for pre-2026-07-10
        // dates the only copy. The parents are re-created with NEW ids, so
        // the children cannot simply be kept: they are copied out keyed on
        // uq_call_hist (call_date, department, agent_name), deleted as before
        // (FK-agnostic), and re-attached to the re-created parents below, in
        // this same transaction. A child whose agent is no longer on that
        // date has no parent to join and is dropped, exactly as before.
        // With the mirror ON the children are re-written from the payload,
        // so nothing is stashed.
        keepPhones = !cdrPhonesMirrorEnabled_();
        if (keepPhones) {
          var keep = conn.prepareStatement(
            'CREATE TEMP TABLE cdr_phones_keep_ ON COMMIT DROP AS '
            + 'SELECT d.call_date, d.department, d.agent_name, '
            + 'p.list_type, p.phone_hash, p.duration_sec, p.occurrences '
            + 'FROM call_history_phones p JOIN call_history_dept d ON d.id = p.call_history_id '
            + 'WHERE d.call_date IN (' + cdrIsoDates.map(function () { return '?::date'; }).join(',') + ')');
          for (var kd = 0; kd < cdrIsoDates.length; kd++) keep.setString(kd + 1, cdrIsoDates[kd]);
          keep.execute();
          keep.close();
        }
        var chDel = conn.prepareStatement(
          'DELETE FROM call_history_phones WHERE call_history_id IN ' +
          '(SELECT id FROM call_history_dept WHERE call_date IN (' +
          cdrIsoDates.map(function () { return '?::date'; }).join(',') + '))');
        for (var cd = 0; cd < cdrIsoDates.length; cd++) chDel.setString(cd + 1, cdrIsoDates[cd]);
        chDel.execute();
        chDel.close();
        neonAuthoritativeDateDelete_(conn, 'call_history_dept', cdrIsoDates);
      }
    }
    // F-21: chunked like the DQE/QCD writers (21 params/row; the F-18 bulk
    // CDR mirror can pass many dates at once). ONE commit after all chunks,
    // BEFORE the phone child rows (unchanged ordering -- the children look
    // up committed parent ids).
    // IMP-3: 300 rows/chunk, down from 500. A FULL 500-row chunk measured
    // ~44.2KB of SQL (85-char placeholder x 500 + column list + the ON
    // CONFLICT tail) -- at/over the empirically observed ~44KB Apps Script
    // JDBC cap ("Argument too large: sql"), so every exactly-full chunk on
    // a multi-date bulk mirror was a coin-flip. 300 rows ~= 27KB: safe
    // margin, and the daily path (~250 rows) still fits one statement.
    // R38: inline-literal tuples packed by size; the bound-param statement
    // survives as the per-row fallback for an oversize tuple (see
    // neonInsertInline_). ONE commit after all statements, as before.
    var inlineRes = neonInsertInline_(conn, CDR_INSERT_HEAD_, CDR_INSERT_TAIL_, rows,
      function (r) { return cdrInlineTuple_(r, hasHmac, hmacSecret); },
      function (c, chunk) { cdrBoundInsert_(c, chunk, hasHmac, hmacSecret); });
    // PIPE-4: re-attach the stashed phone children to the re-created parents
    // (same transaction -- a failure rolls the whole replace back).
    var phonesReattached = 0;
    if (keepPhones) {
      var ra = conn.createStatement();
      ra.execute('INSERT INTO call_history_phones '
        + '(call_history_id, list_type, phone_hash, duration_sec, occurrences) '
        + 'SELECT n.id, k.list_type, k.phone_hash, k.duration_sec, k.occurrences '
        + 'FROM cdr_phones_keep_ k JOIN call_history_dept n '
        + 'ON n.call_date = k.call_date AND n.department = k.department AND n.agent_name = k.agent_name '
        + 'ON CONFLICT ON CONSTRAINT uq_phone_entry DO NOTHING');
      if (typeof ra.getUpdateCount === 'function') phonesReattached = ra.getUpdateCount();
      ra.close();
    }
    conn.commit();

    Logger.log('writeCDRRowsToNeon: wrote ' + rows.length + ' main rows' + neonInlineNote_(inlineRes)
      + (keepPhones ? ' (' + phonesReattached + ' phone child row(s) re-attached, PIPE-4)' : '') + '.');

    // Phone child-table inserts (requires HMAC_SECRET + parent row IDs).
    // Skipped when opts.skipPhones -- the deferred off-path mirror (#1)
    // writes them via mirrorCdrPhonesToNeon on its own connection AFTER
    // this main write has committed. Otherwise written inline here on the
    // same connection (preserves the standalone / cdr-report behavior).
    // R27 (Neon storage): the phone children are ALSO gated by the
    // CDR_PHONES_MIRROR Script Property (cdrPhonesMirrorEnabled_) -- OFF
    // unless it is 'on'. call_history_phones was half the 0.5 GB project
    // (indexes larger than its data) and its only reader is Caller Lookup's
    // day-level "Earlier outbound activity", which the per-call
    // outbound_calls capture superseded from 2026-07-10 (the client hides it
    // for dates that have outbound rows). The pre-capture block stays; new
    // days simply stop adding to it. Operator State #57 is the runbook.
    var phoneCount = 0;
    var phonesOn = cdrPhonesMirrorEnabled_();
    if (!(opts && opts.skipPhones) && hasHmac && phonesOn) {
      var hasAnyPhones = rows.some(function(r) {
        return (r.phonesX && String(r.phonesX).trim()) ||
               (r.phonesY && String(r.phonesY).trim()) ||
               (r.phonesZ && String(r.phonesZ).trim());
      });
      if (hasAnyPhones) phoneCount = cdrInsertPhoneChildRows_(conn, rows, hmacSecret);
    }

    return { inserted: rows.length, skipped: 0, phones: phoneCount,
             phonesDeferred: !!(opts && opts.skipPhones), phonesGated: !phonesOn,
             phonesReattached: phonesReattached };

  } catch (e) {
    try { conn.rollback(); } catch (re) {}
    throw e;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * Inserts call_history_phones child rows for `rows` on the given (already
 * open, autoCommit=false) connection, and commits once. Shared by the
 * inline path (writeCDRRowsToNeon) and the deferred off-path mirror
 * (mirrorCdrPhonesToNeon). The parent call_history_dept rows must already
 * be committed -- this looks up their IDs, then parses + HMAC-hashes the
 * phone fields and bulk-inserts.
 *
 * #2 (INLINE literal VALUES, not bound params): the phone child row carries
 * NO untrusted text -- parentId is a DB-generated int, list_type is one of
 * 3 code constants, phone_hash is a 64-char hex HMAC digest, duration /
 * occurrences are ints. All are coerced + validated below, so inlining is
 * injection-safe AND removes the ~5 JDBC bind-bridge calls PER ROW (the
 * dominant per-row Apps Script cost). The main call_history_dept + DQE
 * inserts stay parameterized -- they carry agent names + JSONB.
 *
 * (a) Emits a timing line splitting build(+HMAC) vs insert + the unique-
 * hash count, so the HMAC-vs-insert cost is measurable from the logs.
 */
function cdrInsertPhoneChildRows_(conn, rows, hmacSecret, opts) {
  if (!rows || !rows.length) return 0;
  // F3: normalize null/undefined key parts so the JS-side lookup key
  // matches the DB-readback key (getString returns JS null for a SQL NULL).
  var cdrKeyPart_ = function (x) { return x == null ? '<null>' : String(x); };

  // R33: a caller that already holds the parent ids (the phones-only
  // refill, which fetches a whole date's parents with ONE zero-bind
  // json_agg query) passes them as opts.idMap -- keyed `date|dept|agent`
  // with the cdrKeyPart_ convention -- and the bound-param lookup below
  // (3 binds per row, the dominant cost on a large batch) is skipped.
  var idMap = (opts && opts.idMap) ? opts.idMap : {};
  var lookupNeeded = !(opts && opts.idMap);

  // REP-2: the parent-id lookup is CHUNKED like the inserts (F-21). One
  // (?::date, ?, ?) tuple per input row over the ENTIRE rows array crossed
  // the ~44KB JDBC statement cap around ~2,900 rows -- reachable on the
  // F-18 bulk-archive mirror (whole Pending Archive in one call), which
  // then lost the phone-child mirror for the whole run.
  var CDR_ID_LOOKUP_CHUNK_ROWS = 400;
  var idBytes = 0;   // EG-1
  for (var lk = 0; lookupNeeded && lk < rows.length; lk += CDR_ID_LOOKUP_CHUNK_ROWS) {
    var lkChunk = rows.slice(lk, lk + CDR_ID_LOOKUP_CHUNK_ROWS);
    var joinPlaceholders = lkChunk.map(function() { return '(?::date, ?, ?)'; }).join(',');
    var idSql = 'SELECT d.id, d.call_date::text, d.department, d.agent_name ' +
      'FROM call_history_dept d ' +
      'JOIN (VALUES ' + joinPlaceholders + ') AS v(cd, dept, agent) ' +
      'ON d.call_date = v.cd AND d.department IS NOT DISTINCT FROM v.dept ' +
      'AND d.agent_name IS NOT DISTINCT FROM v.agent';
    var idStmt = conn.prepareStatement(idSql);
    var q = 1;
    for (var j = 0; j < lkChunk.length; j++) {
      idStmt.setString(q++, lkChunk[j].callDate);
      idStmt.setString(q++, lkChunk[j].dept);
      idStmt.setString(q++, lkChunk[j].agentName);
    }
    var idRs = idStmt.executeQuery();
    while (idRs.next()) {
      var idKey = cdrKeyPart_(idRs.getString(2)) + '|' + cdrKeyPart_(idRs.getString(3)) + '|' + cdrKeyPart_(idRs.getString(4));
      idMap[idKey] = idRs.getInt(1);
      idBytes += idKey.length + 8;
    }
    idRs.close(); idStmt.close();
  }
  // EG-1: meter the lookup once per write (both projects define the meter).
  if (idBytes && typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(idBytes, 'mirror:cdr-id-lookup');

  // IMP-4: per-parent DELETE-then-insert. The old upsert was
  // `ON CONFLICT ON CONSTRAINT uq_phone_entry DO NOTHING`, so a force
  // re-import's CORRECTED entries never propagated (stale duration_sec /
  // occurrences kept forever) and entries that DISAPPEARED from the
  // re-exported source lingered as phantoms. Each payload row carries the
  // COMPLETE entry set for its parent (built from that row's own
  // phonesX/Y/Z cells), so deleting the looked-up parents' children first
  // makes the write authoritative PER PARENT -- safe on EVERY caller,
  // including partial-DATE bulk batches (per-parent completeness is what
  // matters, unlike the IMP-5 date-level replace). Same transaction as
  // the inserts: a failed insert rolls the delete back. The ON CONFLICT
  // DO NOTHING below is kept as an intra-payload duplicate guard.
  // (Edge, documented: if NO payload row has phones at all, the caller's
  // hasAnyPhones gate skips this helper entirely, so an
  // every-list-emptied re-import day would keep stale children --
  // practically unreachable.)
  var parentIds = [];
  for (var pidKey in idMap) {
    var pv = parseInt(idMap[pidKey], 10);
    if (isFinite(pv)) parentIds.push(pv);
  }
  if (parentIds.length) {
    var DEL_CHUNK = 500;   // ints, ~10 chars each -- ~5KB per statement
    var delStmt = conn.createStatement();
    for (var doff = 0; doff < parentIds.length; doff += DEL_CHUNK) {
      delStmt.execute('DELETE FROM call_history_phones WHERE call_history_id IN ('
        + parentIds.slice(doff, doff + DEL_CHUNK).join(',') + ')');
    }
    delStmt.close();
  }

  // ---- build + hash (timed) ----
  var tBuild = Date.now();
  var TYPE_LITERAL_ = {
    ob_ext_list_total:    "'ob_ext_list_total'",
    ob_ext_list_answered: "'ob_ext_list_answered'",
    ob_ext_list_missed:   "'ob_ext_list_missed'"
  };
  var phoneValues = [];   // pre-rendered injection-safe inline "(...)" tuples
  for (var k = 0; k < rows.length; k++) {
    var key = cdrKeyPart_(rows[k].callDate) + '|' + cdrKeyPart_(rows[k].dept) + '|' + cdrKeyPart_(rows[k].agentName);
    var pid = parseInt(idMap[key], 10);
    if (!isFinite(pid)) continue;   // no parent row -> skip (idempotent)
    var phoneSets = [
      { raw: rows[k].phonesX, type: 'ob_ext_list_total' },
      { raw: rows[k].phonesY, type: 'ob_ext_list_answered' },
      { raw: rows[k].phonesZ, type: 'ob_ext_list_missed' }
    ];
    for (var ps = 0; ps < phoneSets.length; ps++) {
      var typeLit = TYPE_LITERAL_[phoneSets[ps].type];
      if (!typeLit) continue;       // only the 3 known list types
      var parsed = cdrParsePhoneField_(phoneSets[ps].raw, hmacSecret);
      for (var ph = 0; ph < parsed.length; ph++) {
        // phone_hash is a 64-char hex digest (or null) -> inline-safe.
        var h = parsed[ph].phone_hash;
        var hashLit = (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) ? "'" + h + "'" : 'NULL';
        var dur = parseInt(parsed[ph].duration_sec, 10); if (!isFinite(dur)) dur = 0;
        var occ = parseInt(parsed[ph].occurrences, 10);  if (!isFinite(occ)) occ = 0;
        phoneValues.push('(' + pid + ',' + typeLit + ',' + hashLit + ',' + dur + ',' + occ + ')');
      }
    }
  }
  var buildMs = Date.now() - tBuild;
  var uniqueHashes = Object.keys(CDR_HMAC_CACHE_).length;

  if (!phoneValues.length) {
    // IMP-4: commit the per-parent delete above -- when a re-import removed
    // every entry for these parents, the delete alone IS the correction
    // (returning uncommitted would roll it back on close).
    if (parentIds.length) conn.commit();
    Logger.log('cdrInsertPhoneChildRows_: 0 phone rows | build+hash ' + buildMs + 'ms (' + uniqueHashes + ' unique hashes).');
    return 0;
  }

  // ---- insert (timed) ----
  // Inline VALUES means the only limit is the SQL-string size (Apps Script
  // throws "Argument too large: sql" near ~44KB). Each tuple is ~100 chars,
  // so 200 rows is ~20KB -- safely under, and far fewer round-trips than the
  // old 500-row bound-param chunks. ONE commit after all chunks
  // (all-or-nothing with the IMP-4 per-parent delete above; ON CONFLICT
  // DO NOTHING guards intra-payload duplicates only).
  var tInsert = Date.now();
  var INSERT_CHUNK = 200;
  var stmt = conn.createStatement();
  var chunks = 0, off = 0;
  while (off < phoneValues.length) {
    var sql = 'INSERT INTO call_history_phones ' +
      '(call_history_id, list_type, phone_hash, duration_sec, occurrences) VALUES ' +
      phoneValues.slice(off, off + INSERT_CHUNK).join(',') +
      ' ON CONFLICT ON CONSTRAINT uq_phone_entry DO NOTHING';
    stmt.execute(sql);
    off += INSERT_CHUNK;
    chunks++;
  }
  stmt.close();
  conn.commit();
  var insertMs = Date.now() - tInsert;

  Logger.log('cdrInsertPhoneChildRows_: wrote ' + phoneValues.length + ' phone child rows | '
    + 'build+hash ' + buildMs + 'ms (' + uniqueHashes + ' unique hashes) | '
    + 'insert ' + insertMs + 'ms (' + chunks + ' chunks).');
  return phoneValues.length;
}

/**
 * Deferred off-path CDR phone-child mirror (#1). Invoked from a one-shot
 * trigger AFTER the synchronous import has written the parent
 * call_history_dept rows (so the parent-ID lookup resolves). `rows` need
 * carry only { callDate, dept, agentName, phonesX, phonesY, phonesZ } --
 * the same keys the synchronous main write used. Opens its OWN connection
 * (the import's is long closed). Idempotent (ON CONFLICT DO NOTHING), so
 * re-running / overlap is harmless. Returns { phones, skipped }.
 */
function mirrorCdrPhonesToNeon(rows) {
  if (!rows || !rows.length) return { phones: 0, skipped: 0 };
  if (!cdrPhonesMirrorEnabled_()) {
    Logger.log('mirrorCdrPhonesToNeon: CDR_PHONES_MIRROR is not "on" — phone mirror retired (R27).');
    return { phones: 0, skipped: 0, phonesGated: true };
  }
  CDR_HMAC_CACHE_ = {};   // reset the per-run phone-hash memo
  var hmacSecret = PropertiesService.getScriptProperties().getProperty('HMAC_SECRET');
  if (!hmacSecret) {
    Logger.log('mirrorCdrPhonesToNeon: HMAC_SECRET not set — skipping phone mirror.');
    return { phones: 0, skipped: rows.length };
  }
  var conn = getReachableNeonConn_();
  if (!conn) {
    Logger.log('mirrorCdrPhonesToNeon: Neon unreachable — skipping ' + rows.length + ' rows.');
    return { phones: 0, skipped: rows.length };
  }
  try {
    conn.setAutoCommit(false);   // PIPE-5: inside the try, so a throw here still reaches the finally's close()
    var n = cdrInsertPhoneChildRows_(conn, rows, hmacSecret);
    return { phones: n, skipped: 0 };
  } catch (e) {
    try { conn.rollback(); } catch (re) {}
    throw e;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * R27: the call_history_phones write gate. The child rows are written ONLY
 * when this project's CDR_PHONES_MIRROR Script Property is exactly 'on'
 * (case-insensitive). Unset = OFF: the deploy itself stops the growth, and
 * turning it back on is one property, no redeploy. Read per call (cheap; a
 * handful of calls per import). Same rule in both INV-16 copies.
 */
function cdrPhonesMirrorEnabled_() {
  try {
    var v = PropertiesService.getScriptProperties().getProperty('CDR_PHONES_MIRROR');
    return String(v || '').trim().toLowerCase() === 'on';
  } catch (e) { return false; }
}

// -- CDR field-parsing helpers (inlined for INV-16 portability) ---------------

function cdrTimeToSeconds_(val) {
  if (!val) return 0;
  var s = String(val).trim();
  var parts = s.split(':');
  if (parts.length !== 3) return 0;
  return (parseInt(parts[0]) || 0) * 3600 + (parseInt(parts[1]) || 0) * 60 + (parseInt(parts[2]) || 0);
}

function cdrHashPhone_(raw, secret) {
  if (!raw || !secret) return null;
  var cleaned = String(raw).trim();
  if (!cleaned) return null;
  // A2: memoize within a run. secret is constant per run, so keying on
  // the cleaned number is safe; the cache is reset at the top of
  // writeCDRRowsToNeon. Hash is deterministic, so a stale-cache read can
  // only ever return the correct value.
  var cached = CDR_HMAC_CACHE_[cleaned];
  if (cached !== undefined) return cached;
  var bytes = Utilities.computeHmacSha256Signature(cleaned, secret);
  var hex = bytes.map(function(b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  CDR_HMAC_CACHE_[cleaned] = hex;
  return hex;
}

function cdrLooksLikePhone_(str) {
  return /^\+?[\d\s\-().]{7,}$/.test(String(str).trim());
}

function cdrParseNameFieldJson_(val, isUnused, secret) {
  if (!val) return null;
  var raw = String(val).trim();
  if (!raw) return null;

  var pipeIndex = raw.indexOf('|');
  var internalRaw = pipeIndex >= 0 ? raw.substring(0, pipeIndex).trim() : raw;
  var externalRaw = pipeIndex >= 0 ? raw.substring(pipeIndex + 1).trim() : '';

  function parseEntries(str, isExt) {
    if (!str) return [];
    // Split on an entry-separator comma: one followed by the start of a
    // new "Name (count)" entry. The lookahead character class must cover
    // every plausible first character of a name so entries that begin
    // with a lowercase letter ("de la Cruz"), an accented capital
    // ("Ángel"), or a digit ("311 Service") aren't silently glued onto
    // the previous entry's name/count. (Was [A-Z+'], which dropped those
    // -- a quiet data-fidelity bug in the Neon JSONB name-list fields.)
    var entries = str.split(/,\s*(?=[A-Za-zÀ-ÿ0-9+'])/);
    var out = [];
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i].trim();
      if (!entry) continue;
      var countMatch = entry.match(/\((\d+)\)\s*$/);
      var count = countMatch ? parseInt(countMatch[1]) : 1;
      var nameRaw = countMatch ? entry.replace(countMatch[0], '').trim() : entry;
      if (cdrLooksLikePhone_(nameRaw)) {
        // P-2 hardening: a phone-shaped entry is a raw number regardless of
        // which side of the "|" it sits on -- a pre-fix external-only cell
        // (see autoImport.js::join) parses as internal, and no employee name
        // is phone-shaped, so hashing here can never mask a legitimate
        // internal display name. Hash-only shape on BOTH sides.
        out.push({ display: null, phone_hash: cdrHashPhone_(nameRaw, secret), count: count });
      } else if (isExt) {
        // IMP-12 (owner ruling): an external non-phone CNAM string is often
        // a PERSONAL name (patients, at a med-supply company) -- store
        // INITIALS ONLY in Neon, never the raw name. The same pipeline
        // HMACs every phone number for PHI; the sheet-side raw name is
        // accepted policy, but the Neon mirror must not carry it. Rows
        // written before this change keep their raw values until the date
        // is re-imported.
        out.push({ display: cdrMaskExternalName_(nameRaw), phone_hash: null, count: count });
      } else {
        out.push({ display: nameRaw, phone_hash: null, count: count });
      }
    }
    return out;
  }

  var result = { internal: parseEntries(internalRaw, false), external: parseEntries(externalRaw, true) };
  return JSON.stringify(result);
}

// IMP-12: reduce an external CNAM display name to initials ("SMITH JOHN"
// -> "S.J.") so no raw personal name lands in Neon JSONB. Null when the
// string has no word characters to take initials from.
function cdrMaskExternalName_(name) {
  var parts = String(name == null ? '' : name).trim().split(/\s+/).filter(function (p) { return p; });
  var initials = [];
  for (var i = 0; i < parts.length; i++) {
    var ch = parts[i].charAt(0);
    if (/[A-Za-zÀ-ÿ0-9]/.test(ch)) initials.push(ch.toUpperCase());
  }
  return initials.length ? initials.join('.') + '.' : null;
}

function cdrParsePhoneField_(val, secret) {
  if (!val) return [];
  var raw = String(val).trim().replace(/^'/, '');
  if (!raw) return [];
  var results = [];
  // The leading "+" is OPTIONAL: the CDR feed usually emits "+<digits>"
  // but occasionally a bare "<digits>" -- requiring "+" silently dropped
  // those entries from the phone child mirror (data loss). cdrLooksLikePhone_
  // already treats "+" as optional, so match it here too. Normalize the
  // captured number to the canonical "+<digits>" form BEFORE hashing so a
  // bare number hashes identically to its "+"-prefixed twin (otherwise the
  // same physical number would split into two hashes in call_history_phones).
  var entryRegex = /(\+?[\d]+)\s+([\d:]+)(?:\s+\((\d+)\))?/g;
  var match;
  while ((match = entryRegex.exec(raw)) !== null) {
    var phone = match[1].charAt(0) === '+' ? match[1] : '+' + match[1];
    results.push({
      phone_hash:   cdrHashPhone_(phone, secret),
      duration_sec: cdrTimeToSeconds_(match[2]),
      occurrences:  match[3] ? parseInt(match[3]) : 1
    });
  }
  return results;
}