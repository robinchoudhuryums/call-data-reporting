// ============================================================================
// neonEgress.js — month-to-date Neon read metering for the CDR IMPORT project
// ----------------------------------------------------------------------------
// EG-1 (Neon usage, 2026-12-11). cdr-report has metered its Neon reads since
// the second transfer-cap overage (its own neonEgress.js), and the dashboard
// since R24. This project was the last one unmetered: its Neon traffic is
// mostly mirror WRITES, which are not egress, but it also READS -- the shared
// neonWrite.js id lookup on every daily mirror, the bulk run's before/after
// key lists, the backfills' mirrored-date lists, the insurer hash list, and
// the date-whole ledger counts. Script Properties are per-project, so neither
// of the other gauges can see any of that.
//
// SAME SHAPE and SAME FUNCTION NAMES as cdr-report's copy, on purpose: the
// INV-16-duplicated neonWrite.js calls `cdrNoteEgress_` behind a typeof guard,
// so one byte-identical callsite meters in whichever project runs it. Same
// key (`NEON_EGRESS_MTD`), different store; the month's TOTAL is the sum of
// the three projects. Read this one with `showNeonEgress()` (CDR Tools ->
// Neon Mirror -> Neon read volume).
//
// CONTRACT: best-effort, post-fetch, never gates a read and never throws.
// ============================================================================

var CDR_EGRESS_PROP_ = 'NEON_EGRESS_MTD';
var CDR_EGRESS_MAX_SURFACES_ = 24;   // matches the dashboard's cap

/** Current UTC month key, 'YYYY-MM'. Matches the dashboard's keying. */
function cdrEgressMonthKey_() {
  var d = new Date();
  var m = d.getUTCMonth() + 1;
  return d.getUTCFullYear() + '-' + (m < 10 ? '0' : '') + m;
}

/**
 * Adds one instrumented read to the month-to-date counters.
 * `bytes` is the payload length WE received (so the figure is a FLOOR: it
 * counts payloads, not the wire — TLS, protocol framing and handshakes sit
 * outside it, exactly as on the dashboard side).
 * Unknown/overflow labels land in 'other'. Never throws.
 */
function cdrNoteEgress_(bytes, surface) {
  try {
    var n = Number(bytes) || 0;
    if (n <= 0) return;
    var props = PropertiesService.getScriptProperties();
    var key = cdrEgressMonthKey_();
    var cur = null;
    try { cur = JSON.parse(props.getProperty(CDR_EGRESS_PROP_) || 'null'); } catch (e) { cur = null; }
    if (!cur || cur.m !== key) cur = { m: key, bytes: 0, reads: 0 };
    cur.bytes += n;
    cur.reads += 1;
    if (!cur.by || typeof cur.by !== 'object') cur.by = {};
    var label = String(surface || 'other').trim().slice(0, 24) || 'other';
    if (!cur.by[label] && Object.keys(cur.by).length >= CDR_EGRESS_MAX_SURFACES_) label = 'other';
    var s = cur.by[label] || (cur.by[label] = { b: 0, r: 0 });
    s.b += n;
    s.r += 1;
    props.setProperty(CDR_EGRESS_PROP_, JSON.stringify(cur));
  } catch (e) { /* best-effort -- a gauge must never break a read */ }
}

/**
 * { month, bytes, reads, top:[{label,bytes,reads}] } for this project.
 * A stale month reads as ZERO rather than as last month's total -- the same
 * rule as the dashboard's readNeonEgress_, so a quiet month is not mistaken
 * for a busy one that simply stopped being written to.
 */
function cdrReadEgress_() {
  var out = { month: cdrEgressMonthKey_(), bytes: 0, reads: 0, top: [], staleMonth: null };
  try {
    var props = PropertiesService.getScriptProperties();
    var cur = null;
    try { cur = JSON.parse(props.getProperty(CDR_EGRESS_PROP_) || 'null'); } catch (e) { cur = null; }
    if (!cur) return out;
    if (cur.m !== out.month) {
      // Surfaced rather than silently zeroed: a frozen record is itself a
      // finding (it means reads STOPPED), and that is precisely what a
      // read-source flip or an outage looks like from here.
      out.staleMonth = cur.m || null;
      return out;
    }
    out.bytes = Number(cur.bytes) || 0;
    out.reads = Number(cur.reads) || 0;
    var by = (cur.by && typeof cur.by === 'object') ? cur.by : {};
    out.top = Object.keys(by).map(function (k) {
      return { label: k, bytes: Number(by[k].b) || 0, reads: Number(by[k].r) || 0 };
    }).sort(function (a, b) { return b.bytes - a.bytes; });
  } catch (e) { /* best-effort */ }
  return out;
}

function cdrEgressMb_(bytes) { return Math.round((Number(bytes) || 0) / 10485.76) / 100; }

/**
 * EDITOR/MENU-RUN. Logs this project's month-to-date Neon read volume and the
 * per-surface ranking. The point of the ranking: egress reduction should start
 * from evidence, not from guessing which report "feels heavy".
 *
 * NB this covers the CDR IMPORT project only. The dashboard and cdr-report
 * keep their own counters under the same key; add the three for a total.
 * Mirror WRITES are not counted -- they are not egress.
 */
function showNeonEgress() {
  var e = cdrReadEgress_();
  var lines = ['Neon read volume (CDR Import project) — ' + e.month];
  if (e.staleMonth) {
    lines.push('  no reads recorded this month; last record was ' + e.staleMonth
      + ' (a frozen counter means reads STOPPED — an outage or a read-source flip)');
  } else {
    lines.push('  total: ' + cdrEgressMb_(e.bytes) + ' MB over ' + e.reads + ' reads');
    if (!e.top.length) lines.push('  (no per-surface attribution yet)');
    e.top.forEach(function (t) {
      lines.push('  ' + t.label + ': ' + cdrEgressMb_(t.bytes) + ' MB / ' + t.reads + ' reads');
    });
  }
  lines.push('  NOTE: a FLOOR (payload bytes, not wire). The dashboard and CDR');
  lines.push('  Report projects meter separately under the same key.');
  var msg = lines.join('\n');
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch (e2) { /* editor-run: log only */ }
  return e;
}
