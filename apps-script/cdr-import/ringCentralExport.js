// ============================================================================
// ringCentralExport.js -- receiving a RingCentral "Call Records" export
// (cutover batch R1; docs/ringcentral-migration-plan.md).
//
// Two tools, both on the tab you have open (File -> Import -> Upload the CSV /
// Excel export -> "Insert new sheet(s)" gives you one):
//
//   keepRingCentralExport()     -- files the raw export, untouched, as one
//     RC_Calls_<YYYY-MM-DD> tab per day. NOT a Call_Legs tab: nothing imports
//     it, no reader looks at it, and the retention prune does not touch it (it
//     ages Call_Legs_* only). It is the source the converter will read, and
//     the reason a late converter loses nothing.
//   diagnoseRingCentralExport() -- READ-ONLY. Which call SHAPES the export
//     holds (hops, types, results, segments used) and which queue / staff names
//     this project would not recognize.
//
// PHI: the raw tab holds callers' numbers, exactly as a Call_Legs tab does, in
// the same workbook. The REPORT holds none: no number, no call id, and no name
// from the outside end of a call.
//
// The export's times are Central wall time and the tab's date is the export's
// OWN (Central) date. Moving to Pacific is the converter's job, not this file's.
// ============================================================================

var RC_RAW_TAB_PREFIX_ = 'RC_Calls_';
var RC_FUTURE_SLACK_MS_ = 10 * 60 * 1000;   // clock skew allowed before "the zone is wrong"
var RC_MAX_SHAPES_ = 30;                    // report cap, most common first
var RC_SEGMENT_KEYS_ = ['SETUP', 'IVR_PROMPT', 'FORWARDING', 'RINGING', 'LIVE_TALK', 'HOLD',
                        'PARK', 'TRANSFER', 'VM_GREETING', 'VOICEMAIL'];

// ---- pure helpers -----------------------------------------------------------

/** Free text from the provider, made safe to print: long digit runs masked, capped. */
function rcSafeText_(v, max) {
  var s = rcStr_(v).replace(/\s+/g, ' ').replace(/\+?\(?\d[\d\s().\-]{5,}\d/g, '#').replace(/\d{5,}/g, '#');
  max = max || 40;
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Wall-clock ms -> 'YYYY-MM-DD' / 'HH:MM'. */
function rcWallIso_(ms) { return new Date(ms).toISOString().slice(0, 10); }
function rcWallHm_(ms) { return new Date(ms).toISOString().slice(11, 16); }

/** The header row + column index of a Call Records grid. Throws like the converter does. */
function rcOpenGrid_(grid) {
  var hr = rcFindHeaderRow_(grid);
  if (hr < 0) {
    throw new Error('This tab is not a RingCentral Call Records export: no header row with "Call Id", "Hop Id" and '
      + '"Date-Time" in its first ' + RC_HEADER_SCAN_ROWS + ' rows. Open the tab the export was imported into, then try again.');
  }
  var hx = rcHeaderIndex_(grid[hr]);
  if (hx.missingRequired.length) {
    throw new Error('The export is missing column(s) the converter needs: ' + hx.missingRequired.join(', ')
      + '. Turn them on in the Call Records table\'s column settings and export again.');
  }
  return { headerRow: hr, idx: hx.idx, missingOptional: hx.missingOptional };
}

/**
 * PURE. Split an export into days WITHOUT changing a cell. A call belongs to
 * the date of its earliest row, so one that runs past midnight stays whole.
 * Refuses (throws) rather than keep a row the converter could not read, and when a call is
 * later than now: exports carry no zone label, and a time in the future is the
 * one proof available that the report was not set to Central.
 * `nowWallMs` = the current Central wall clock (a UTC epoch used as a calendar).
 */
function rcExportDays_(grid, nowWallMs) {
  var g = rcOpenGrid_(grid);
  var calls = {}, kept = [], bad = [], skipped = 0, lastMs = null;
  for (var i = g.headerRow + 1; i < grid.length; i++) {
    var r = grid[i] || [];
    var id = rcStr_(r[g.idx.CALL_ID]);
    if (rcIsBlank_(id) || RC_AGGREGATE_LABEL_RE.test(id)) {
      if (r.some(function (v) { return !rcIsBlank_(v); })) skipped++;
      continue;
    }
    var ms = rcParseWallMs_(r[g.idx.DATE_TIME]);
    // Everything the converter will need to read, checked while the file is at hand.
    var readable = ms != null && /^\d+$/.test(rcStr_(r[g.idx.HOP_ID])) && ['LENGTH'].concat(RC_SEGMENT_KEYS_).every(function (k) {
      return g.idx[k] < 0 || rcDurationToSec_(r[g.idx[k]]) != null;
    });
    if (!readable) { bad.push(i + 1); continue; }
    if (calls[id] == null || ms < calls[id]) calls[id] = ms;
    if (lastMs == null || ms > lastMs) lastMs = ms;
    kept.push({ id: id, row: r, ms: ms });
  }
  if (bad.length) {
    throw new Error(bad.length + ' row(s) have a Date-Time, duration or Hop Id that cannot be read (sheet row '
      + bad.slice(0, 5).join(', ') + (bad.length > 5 ? ', …' : '') + '). Nothing was saved. '
      + 'Import the file again with "Convert text to numbers, dates, and formulas" turned off.');
  }
  if (!kept.length) throw new Error('The export has a header row but no calls.');
  if (nowWallMs != null && lastMs > nowWallMs + RC_FUTURE_SLACK_MS_) {
    throw new Error('The export\'s last call is ' + Math.round((lastMs - nowWallMs) / 60000)
      + ' minutes in the FUTURE by Central time, so the report was not set to Central time. Nothing was saved. '
      + 'Set the report\'s time zone to Central Time (US & Canada), not a fixed UTC offset, and export again.');
  }
  var byIso = {};
  kept.forEach(function (k) {
    var iso = rcWallIso_(calls[k.id]);
    var d = byIso[iso] = byIso[iso] || { iso: iso, rows: [], ids: {}, firstMs: k.ms, lastMs: k.ms };
    d.rows.push(k.row);
    d.ids[k.id] = true;
    if (k.ms < d.firstMs) d.firstMs = k.ms;
    if (k.ms > d.lastMs) d.lastMs = k.ms;
  });
  return {
    header: grid[g.headerRow].slice(),
    skipped: skipped,
    missingOptional: g.missingOptional,
    days: Object.keys(byIso).sort().map(function (iso) {
      var d = byIso[iso];
      return { iso: iso, rows: d.rows, calls: Object.keys(d.ids).length, firstMs: d.firstMs, lastMs: d.lastMs };
    })
  };
}

function rcDayLine_(d) {
  return d.iso + ': ' + d.calls + ' calls (' + d.rows.length + ' rows), ' + rcWallHm_(d.firstMs) + ' to ' + rcWallHm_(d.lastMs);
}

/** What one end of a hop is, without saying who: "queue, extension" / "outside, full number". */
function rcPartyKind_(name, number, look) {
  var n = rcIsBlank_(name) ? '' : rcStr_(name);
  var d = rcNumber_(number).replace(/\D/g, '');
  var who = !n ? 'no name' : look.isQueue(n) ? 'QUEUE' : look.onRoster(n) ? 'STAFF' : 'other name';
  return who + ', ' + (!d ? 'no number' : d.length <= 6 ? 'extension' : 'full number');
}

/**
 * PURE. The describe-this-export report. `look` = { isQueue(name),
 * onRoster(name), rosterRead: bool }. Returns { text, calls, shapes,
 * unknownNames } -- `text` never holds a number, a call id or an outside
 * party's name.
 */
function rcDescribeExport_(grid, look) {
  var g = rcOpenGrid_(grid), idx = g.idx;
  var cell = function (r, k) { return idx[k] < 0 ? '' : r[idx[k]]; };
  var calls = {}, order = [], unreadable = 0;
  var sums = { ok: 0, off: 0 }, firstMs = null, lastMs = null;
  var inside = {}, outside = {}, staffSeen = {}, queuesSeen = {};
  for (var i = g.headerRow + 1; i < grid.length; i++) {
    var r = grid[i] || [], id = rcStr_(cell(r, 'CALL_ID'));
    if (rcIsBlank_(id) || RC_AGGREGATE_LABEL_RE.test(id)) continue;
    var ms = rcParseWallMs_(cell(r, 'DATE_TIME')), len = rcDurationToSec_(cell(r, 'LENGTH')), segs = [], total = 0, bad = false;
    RC_SEGMENT_KEYS_.forEach(function (k) {
      var s = rcDurationToSec_(cell(r, k));
      if (s == null) { bad = true; return; }
      total += s;
      if (s > 0) segs.push({ label: RC_CR_FIELDS[k].header, sec: s });
    });
    var hop = rcStr_(cell(r, 'HOP_ID'));
    if (ms == null || len == null || bad || !/^\d+$/.test(hop)) { unreadable++; continue; }
    if (Math.abs(total - len) <= 1) sums.ok++; else sums.off++;
    if (firstMs == null || ms < firstMs) firstMs = ms;
    if (lastMs == null || ms > lastMs) lastMs = ms;
    var dir = rcStr_(cell(r, 'DIRECTION')), origin = rcStr_(cell(r, 'ORIGIN'));
    var internal = origin.toLowerCase() === 'internal', inbound = dir.toLowerCase() === 'inbound';
    [['FROM_NAME', internal || !inbound], ['TO_NAME', internal || inbound]].forEach(function (p) {
      var n = cell(r, p[0]);
      if (rcIsBlank_(n)) return;
      n = rcStr_(n);
      if (!p[1]) { outside[n] = true; return; }
      if (look.isQueue(n)) queuesSeen[n] = true;
      else if (look.onRoster(n)) staffSeen[n] = true;
      else inside[n] = (inside[n] || 0) + 1;
    });
    if (!calls[id]) { calls[id] = []; order.push(id); }
    calls[id].push({
      hop: parseInt(hop, 10), ms: ms, len: len, segs: segs,
      text: rcSafeText_(dir) + '/' + rcSafeText_(origin)
        + (rcIsBlank_(cell(r, 'CALL_TYPE')) ? '' : ' "' + rcSafeText_(cell(r, 'CALL_TYPE')) + '"')
        + ' from [' + rcPartyKind_(cell(r, 'FROM_NAME'), cell(r, 'FROM_NUMBER'), look) + ']'
        + ' to [' + rcPartyKind_(cell(r, 'TO_NAME'), cell(r, 'TO_NUMBER'), look) + ']'
        + ' -> ' + (rcSafeText_(cell(r, 'CALL_RESPONSE')) || '(no response)') + ' / ' + (rcSafeText_(cell(r, 'RESULT')) || '(no result)')
    });
  }
  var shapes = {}, multi = 0, notFromZero = 0, repeats = 0;
  order.forEach(function (id) {
    var hops = calls[id].sort(function (a, b) { return a.hop - b.hop || a.ms - b.ms; });
    if (hops.length > 1) multi++;
    if (hops[0].hop !== 0) notFromZero++;
    if (hops.some(function (x, j) { return j > 0 && x.hop === hops[j - 1].hop; })) repeats++;
    var key = hops.map(function (x) {
      return 'hop ' + x.hop + ' ' + x.text + ' {' + x.segs.map(function (s) { return s.label; }).join(', ') + '}';
    }).join('\n');
    var sh = shapes[key] = shapes[key] || { key: key, n: 0, hops: hops };   // the first call is the example
    sh.n++;
  });
  var list = Object.keys(shapes).map(function (k) { return shapes[k]; }).sort(function (a, b) { return b.n - a.n; });
  var unknown = Object.keys(inside).filter(function (n) { return !outside[n]; })
    .sort(function (a, b) { return inside[b] - inside[a]; });

  var L = [];
  L.push('RingCentral export: ' + order.length + ' calls'
    + (firstMs == null ? '' : ', ' + rcWallIso_(firstMs) + ' ' + rcWallHm_(firstMs) + ' to ' + rcWallIso_(lastMs) + ' ' + rcWallHm_(lastMs) + ' (as exported)')
    + '. ' + multi + ' have more than one hop.');
  if (g.missingOptional.length) L.push('Columns not in the export: ' + g.missingOptional.join(', '));
  if (unreadable) L.push('WARNING: ' + unreadable + ' row(s) could not be read (date, duration or Hop Id) and are left out below.');
  L.push('Hop Ids: ' + notFromZero + ' call(s) do not start at 0; ' + repeats + ' repeat a Hop Id.');
  L.push('Length = sum of its segments on ' + sums.ok + ' row(s), not on ' + sums.off + '.');
  L.push('');
  L.push('QUEUE names recognized: ' + (Object.keys(queuesSeen).sort().join(', ') || 'none'));
  L.push(look.rosterRead ? 'Staff names matching the roster: ' + Object.keys(staffSeen).length
    : 'The roster could not be read, so staff names were not checked.');
  L.push('Names on the company side matching neither a queue nor the roster (' + unknown.length + '): '
    + (unknown.slice(0, 60).map(function (n) { return rcSafeText_(n, 60) + ' ×' + inside[n]; }).join('; ') || 'none')
    + (unknown.length > 60 ? '; …' : ''));
  if (unknown.length) L.push('  (These should all be staff, queues or menus. Remove anything else before sharing this report.)');
  L.push('');
  L.push('CALL SHAPES (' + list.length + '), most common first; the example line gives seconds only:');
  list.slice(0, RC_MAX_SHAPES_).forEach(function (sh, n) {
    L.push('#' + (n + 1) + ' -- ' + sh.n + ' call(s)');
    L.push('  ' + sh.key.replace(/\n/g, '\n  '));
    var t0 = sh.hops.reduce(function (m, x) { return Math.min(m, x.ms); }, Infinity);
    L.push('  example: ' + sh.hops.map(function (x) {
      return 'hop ' + x.hop + ' +' + Math.round((x.ms - t0) / 1000) + 's length ' + x.len + 's'
        + (x.segs.length ? ' (' + x.segs.map(function (s) { return s.label + ' ' + s.sec; }).join(', ') + ')' : '');
    }).join(' | '));
  });
  if (list.length > RC_MAX_SHAPES_) L.push('… and ' + (list.length - RC_MAX_SHAPES_) + ' rarer shape(s) not listed.');
  return { text: L.join('\n'), calls: order.length, shapes: list.length, unknownNames: unknown };
}

// ---- live wrappers ----------------------------------------------------------

/** Now, as a Central wall clock in the same "calendar epoch" rcParseWallMs_ uses. */
function rcNowWallMs_() {
  return rcParseWallMs_(Utilities.formatDate(new Date(), 'America/Chicago', 'yyyy-MM-dd HH:mm:ss'));
}

/** The live queue / roster lookups. A failed roster read is said, never guessed around. */
function rcLiveLookups_() {
  var roster = null, canon = null, rosterRead = false;
  try {
    icLoadConfiguredQueueNames_();
    var target = SpreadsheetApp.openById(getTargetSsId_());
    var cfg = target.getSheetByName('DO NOT EDIT!');
    canon = loadRosterCanonicalNames_(target);
    if (cfg && !canon.readError) {
      roster = tfReadRoster_(cfg);
      rosterRead = Object.keys(roster.names).length > 0;
    }
  } catch (e) {
    Logger.log('RingCentral lookups: roster not read: %s', e && e.message ? e.message : e);
  }
  var canonical = function (n) { return rosterRead ? canonicalizeAgentNameWith_(canon, rcStr_(n)) : rcStr_(n); };
  return {
    rosterRead: rosterRead,
    roster: roster || { names: {}, extsOfName: {} },
    canonical: canonical,
    isQueue: function (n) { return icIsQueueName_(n); },
    onRoster: function (n) { return rosterRead && !!roster.names[canonical(n)]; }
  };
}

/** Write one raw day as PLAIN TEXT (a coerced duration or id could not be converted later). */
function rcWriteRawDay_(ss, header, day) {
  var name = RC_RAW_TAB_PREFIX_ + day.iso, grid = [header].concat(day.rows);
  var out = writeCallLegsTab_(ss, name, grid, {
    beforeWrite: function () {
      var sh = ss.getSheetByName(name);
      if (sh.getMaxRows() < grid.length) sh.insertRowsAfter(sh.getMaxRows(), grid.length - sh.getMaxRows());
      if (sh.getMaxColumns() < header.length) sh.insertColumnsAfter(sh.getMaxColumns(), header.length - sh.getMaxColumns());
      sh.getRange(1, 1, grid.length, header.length).setNumberFormat('@');
    }
  });
  return out;
}

/**
 * CDR Tools -> RingCentral -> "Keep this export (raw)…". Never overwrites a
 * kept day, never deletes the tab it read, and leaves today out: today is not
 * finished, and a kept half day would look like a whole one.
 */
function keepRingCentralExport() {
  var ui = SpreadsheetApp.getUi();
  var title = 'Keep RingCentral export';
  var ss = SpreadsheetApp.getActiveSpreadsheet(), sheet = ss.getActiveSheet();
  if (sheet.getName().indexOf(RC_RAW_TAB_PREFIX_) === 0) { ui.alert(title, 'This tab is already a kept export.', ui.ButtonSet.OK); return null; }
  var nowMs = rcNowWallMs_(), plan;
  try { plan = rcExportDays_(sheet.getDataRange().getDisplayValues(), nowMs); }
  catch (e) { ui.alert(title, e.message, ui.ButtonSet.OK); return null; }
  var today = rcWallIso_(nowMs);
  var days = plan.days.filter(function (d) { return d.iso < today; });
  var hasToday = days.length < plan.days.length;
  if (!days.length) {
    ui.alert(title, 'This export only holds today, which is not finished. Export it again tomorrow. '
      + '("Describe this export" works on today\'s calls.)', ui.ButtonSet.OK);
    return null;
  }
  var ans = ui.alert(title, 'Save these days as ' + RC_RAW_TAB_PREFIX_ + '<date> tabs?\n\n' + days.map(rcDayLine_).join('\n')
    + (hasToday ? '\n\nToday is left out: it is not finished.' : '')
    + (plan.skipped ? '\n\n' + plan.skipped + ' total / summary row(s) are left out.' : '')
    + '\n\nCheck two things: each day covers the whole day, and the times are CENTRAL time '
    + '(the report\'s time zone must be Central Time, which follows daylight saving, not a fixed UTC offset). '
    + 'Nothing is imported into the dashboard.', ui.ButtonSet.OK_CANCEL);
  if (ans !== ui.Button.OK) return null;
  var results = days.map(function (d) {
    var out = rcWriteRawDay_(ss, plan.header, d);
    return { iso: d.iso, outcome: out, line: d.iso + ': ' + (out === 'imported' ? 'saved, ' + d.calls + ' calls' : out) };
  });
  hpSay_(title, results.map(function (r) { return r.line; }).join('\n')
    + '\n\nThe imported tab was not changed. Delete it once every day above reads "saved".');
  return results;
}

/**
 * CDR Tools -> RingCentral -> "Describe this export (read-only)". The open tab,
 * or the newest kept day when the open tab is not an export.
 */
function diagnoseRingCentralExport() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getActiveSheet(), grid = sheet ? sheet.getDataRange().getDisplayValues() : [];
  if (!rcIsCallRecordsGrid_(grid)) {
    var kept = ss.getSheets().map(function (s) { return s.getName(); })
      .filter(function (n) { return /^RC_Calls_\d{4}-\d{2}-\d{2}$/.test(n); }).sort();
    if (kept.length) grid = ss.getSheetByName(kept[kept.length - 1]).getDataRange().getDisplayValues();
  }
  var rep;
  try { rep = rcDescribeExport_(grid, rcLiveLookups_()); }
  catch (e) { hpSay_('Describe RingCentral export', e.message); return null; }
  hpSay_('Describe RingCentral export', rep.text);
  return rep;
}
