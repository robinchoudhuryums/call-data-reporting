/**
 * Individual Report -- the "Direct calls" section (IRD-1, owner 2026-12-29).
 *
 * The long view of calls to and from a person's OWN line, not through a
 * queue: the agent panel (AgentDay.gs) answers "what happened that day", this
 * answers "what happened over these dates, and how has it changed".
 *
 * Public entry:
 *   getIndividualDirect({ department, from, to, agents: [names] })
 *     -> { meta, months, agents: [{ name, int, ext, all, trend }], calls }
 *
 * TWO SOURCES, and each says how far back it goes:
 *   - Totals and the monthly trend: `direct_call_history` (Neon), one row per
 *     person per day, with the `Direct Call History` sheet as the fallback
 *     (same folding, disclosed as meta.fallbackSource, INV-58).
 *   - Time of day, who called, and each call: `direct_calls` (Neon only),
 *     which starts later (meta.calls.captureStart). Read for ONE agent only.
 *     Unreadable reads as "not available", never as zero.
 *
 * Meaning (the Direct Call report's, DirectCallReport.gs): answered + missed
 * + busy are calls TO the line in work hours; busy = rang while the person was
 * already on a call, and is out of the answer rate.
 *
 * WHO IS SHOWN: only agents on the requested department's roster, exact match
 * (INV-04). A floater's own line belongs to their home department, so a name
 * that is not on this roster is returned in meta.offRoster with no figures --
 * and a crafted name reads nothing. A listed person's figures are NOT narrowed
 * by the department stored on the row: this is a report about the person, and
 * someone who changed team keeps their history (as the queue figures do).
 *
 * GATES: manager / admin with access to the department, the Direct release
 * switch and the pause (#98 / #99, agentDayDirectAccess_) -- checked on every
 * request, which is why this is its own RPC and not part of the cached
 * Individual payload. Nothing here is cached.
 *
 * PRIVACY: an outside caller is never a number, a hash or a dial-in -- only
 * how they arrived ("their direct line" / "a main line"). Colleagues are named
 * as the agent panel's Direct tab names them.
 */

/** Most calls listed (newest first). The counts above the list are not capped. */
var IR_DIRECT_LIST_MAX_ = 300;
/** Stored call times are PST; the hour chart is CST like the rest of the app. */
var IR_DIRECT_PST_TO_CST_HOURS_ = 2;

/** PURE. One side's zeroed figures. */
function irDirectZero_() { return { answered: 0, missed: 0, busy: 0, talkSec: 0 }; }

/** PURE. Adds a stored row (or a grouped one) into { int, ext }. */
function irDirectAdd_(into, r) {
  var n = function (v) { return Number(v) || 0; };
  into.int.answered += n(r.ai); into.int.missed += n(r.fi); into.int.busy += n(r.bi); into.int.talkSec += n(r.ti);
  into.ext.answered += n(r.ax); into.ext.missed += n(r.fx); into.ext.busy += n(r.bx); into.ext.talkSec += n(r.tx);
}

/** PURE. A side's figures with its answer rate and average talk time. */
function irDirectShape_(s) {
  return { answered: s.answered, missed: s.missed, busy: s.busy, talkSec: s.talkSec,
    total: s.answered + s.missed + s.busy,
    rate: directCallAnswerRate_(s.answered, s.missed),
    avgTalkSec: s.answered ? Math.round(s.talkSec / s.answered) : null };
}

/**
 * PURE. Rows -> one entry per agent, in the order asked.
 * `win` rows carry { agent, ai, fi, bi, ti, ax, fx, bx, tx }; `trend` rows add
 * `m` ('YYYY-MM'). `monthsWithData` = months in which ANY agent has a stored
 * day: a month outside it is null (no data), never zero.
 */
function irDirectFold_(names, win, trend, monthKeys, monthsWithData) {
  var by = {};
  names.forEach(function (n) { by[n] = { win: { int: irDirectZero_(), ext: irDirectZero_() }, m: {} }; });
  (win || []).forEach(function (r) { if (by[r.agent]) irDirectAdd_(by[r.agent].win, r); });
  (trend || []).forEach(function (r) {
    var a = by[r.agent];
    if (a) irDirectAdd_(a.m[r.m] || (a.m[r.m] = { int: irDirectZero_(), ext: irDirectZero_() }), r);
  });
  return names.map(function (n) {
    var w = by[n].win, all = irDirectZero_();
    Object.keys(all).forEach(function (k) { all[k] = w.int[k] + w.ext[k]; });
    return { name: n, int: irDirectShape_(w.int), ext: irDirectShape_(w.ext), all: irDirectShape_(all),
      trend: monthKeys.map(function (mk) {
        if (!monthsWithData[mk]) return null;
        var m = by[n].m[mk] || { int: irDirectZero_(), ext: irDirectZero_() };
        return { int: { answered: m.int.answered, missed: m.int.missed, busy: m.int.busy },
                 ext: { answered: m.ext.answered, missed: m.ext.missed, busy: m.ext.busy } };
      }) };
  });
}

/** The history read from Neon: { win, trend, dates, months, start, max } or null when it cannot be read. */
function irDirectHistoryNeon_(conn, q) {
  if (!conn) return null;
  try {
    var between = function (a, b) { return "c.call_date BETWEEN '" + a + "'::date AND '" + b + "'::date"; };
    var exc = dcExcSql_(q.trendFrom, q.to, q.dept);   // #81: named department, so no per-row clause
    var cols = ['ai', 'fi', 'bi', 'ti', 'ax', 'fx', 'bx', 'tx'];
    var sums = cols.map(function (k) { return 'sum(' + k + ') AS ' + k; }).join(', ');
    var sql = 'WITH h AS (SELECT c.agent_name AS agent, c.call_date AS d, '
      + 'COALESCE(c.ib_int_answered, 0) AS ai, COALESCE(c.ib_int_missed_free, 0) AS fi, '
      + 'COALESCE(c.ib_int_missed_busy, 0) AS bi, COALESCE(c.ib_int_talk_sec, 0) AS ti, '
      + 'COALESCE(c.ib_ext_answered, 0) AS ax, COALESCE(c.ib_ext_missed_free, 0) AS fx, '
      + 'COALESCE(c.ib_ext_missed_busy, 0) AS bx, COALESCE(c.ib_ext_talk_sec, 0) AS tx '
      + 'FROM direct_call_history c WHERE ' + between(q.trendFrom, q.to)
      + ' AND c.agent_name IN (' + q.names.map(directCallSqlLit_).join(', ') + ')' + exc + ') '
      + "SELECT json_build_object('win', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT agent, " + sums
      +   " FROM h WHERE d >= '" + q.from + "'::date GROUP BY agent) t), "
      + "'trend', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT agent, to_char(d, 'YYYY-MM') AS m, " + sums
      +   ' FROM h GROUP BY 1, 2) t), '
      + "'dates', (SELECT COALESCE(json_agg(DISTINCT to_char(c.call_date, 'YYYY-MM-DD')), '[]') FROM direct_call_history c WHERE "
      +   between(q.from, q.to) + '), '
      + "'months', (SELECT COALESCE(json_agg(DISTINCT to_char(c.call_date, 'YYYY-MM')), '[]') FROM direct_call_history c WHERE "
      +   between(q.trendFrom, q.to) + '), '
      + "'start', (SELECT to_char(min(call_date), 'YYYY-MM-DD') FROM direct_call_history), "
      + "'max', (SELECT to_char(max(call_date), 'YYYY-MM-DD') FROM direct_call_history))::text AS j";
    var stmt = conn.createStatement();
    try { stmt.setQueryTimeout(30); } catch (eT) { /* best-effort bound */ }
    var rs = stmt.executeQuery(sql);
    var j = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct');
    rs.close(); stmt.close();
    var o = j ? JSON.parse(j) : null;
    if (!o) return null;
    var dates = {}, months = {};
    (o.dates || []).forEach(function (d) { dates[d] = true; });
    (o.months || []).forEach(function (m) { months[m] = true; });
    return { win: o.win || [], trend: o.trend || [], dates: dates, months: months, start: o.start || null, max: o.max || null };
  } catch (e) {
    Logger.log('irDirectHistoryNeon_: ' + (e && e.message ? e.message : e));
    if (typeof perCallReadFailed_ === 'function') perCallReadFailed_('direct', e);
    return null;
  }
}

/** The same shape from the `Direct Call History` sheet, or null when there is no sheet. */
function irDirectHistorySheet_(q) {
  try {
    var res = directCallSheetRows_(q.trendFrom, q.to);
    if (!res) return null;
    var want = {}, out = { win: [], trend: [], dates: {}, months: {}, start: res.coverageStart || null, max: res.maxDate || null };
    q.names.forEach(function (n) { want[n] = true; });
    Object.keys(res.present || {}).forEach(function (d) {
      out.months[d.slice(0, 7)] = true;
      if (d >= q.from) out.dates[d] = true;
    });
    res.rows.forEach(function (r) {
      if (!want[r.agent] || (typeof exceptionDayFor_ === 'function' && exceptionDayFor_(r.date, q.dept))) return;
      var x = { agent: r.agent, m: r.date.slice(0, 7),
        ai: r.ibIntAnswered, fi: r.ibIntMissedFree, bi: r.ibIntMissedBusy, ti: r.ibIntTalkSec,
        ax: r.ibExtAnswered, fx: r.ibExtMissedFree, bx: r.ibExtMissedBusy, tx: r.ibExtTalkSec };
      out.trend.push(x);
      if (r.date >= q.from) out.win.push(x);
    });
    return out;
  } catch (e) {
    Logger.log('irDirectHistorySheet_: ' + (e && e.message ? e.message : e));
    return null;
  }
}

/** PURE. 'missed_busy' -> busy; every other unanswered inbound outcome is missed (agentDayDirectSummary_'s rule). */
function irDirectOutcomeKey_(outcome) {
  return outcome === 'answered' ? 'answered' : (outcome === 'missed_busy' ? 'busy' : 'missed');
}

/** PURE. Grouped (h = stored PST hour, outcome, n) rows -> CST hour buckets in order, 8 AM - 4 PM always present. */
function irDirectHours_(rows) {
  var by = {};
  for (var h = 8; h <= 16; h++) by[h] = { h: h, answered: 0, missed: 0, busy: 0 };
  (rows || []).forEach(function (r) {
    if (r.h == null || !isFinite(Number(r.h))) return;
    var k = Number(r.h) + IR_DIRECT_PST_TO_CST_HOURS_;
    (by[k] || (by[k] = { h: k, answered: 0, missed: 0, busy: 0 }))[irDirectOutcomeKey_(r.outcome)] += Number(r.n) || 0;
  });
  return Object.keys(by).map(Number).sort(function (a, b) { return a - b; }).map(function (k) { return by[k]; });
}

/** PURE. Grouped colleague rows -> one entry per colleague: calls they made to this agent, and calls this agent made to them. */
function irDirectColleagues_(rows) {
  var by = {};
  (rows || []).forEach(function (r) {
    var name = r.name || (r.ext ? 'Extension ' + r.ext : 'A colleague');   // agentDayDirect_'s label
    var c = by[name] || (by[name] = { name: name, answered: 0, missed: 0, busy: 0, called: 0, calledConnected: 0 });
    var n = Number(r.n) || 0;
    if (r.direction === 'out') { c.called += n; if (r.outcome === 'connected') c.calledConnected += n; }
    else c[irDirectOutcomeKey_(r.outcome)] += n;
  });
  var inN = function (c) { return c.answered + c.missed + c.busy; };
  return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) {
    return inN(b) - inN(a) || b.called - a.called || (a.name < b.name ? -1 : 1);
  });
}

/**
 * The call-by-call part for ONE agent. `historyDates` (the window's days with
 * stored totals) tells how many of them have call-by-call records. Never
 * throws; { available: false } when it cannot be read.
 */
function irDirectCalls_(conn, agentName, q, historyDates) {
  var out = { available: false, captureStart: null, days: 0, missingDays: 0, hours: [], colleagues: [],
              rows: [], total: 0, afterHours: 0, truncated: false };
  if (!conn) return out;
  try {
    var exc = dcExcSql_(q.from, q.to, q.dept);
    var win = "c.call_date BETWEEN '" + q.from + "'::date AND '" + q.to + "'::date";
    // P2: a call the agent placed to an OUTSIDE number is an outbound call --
    // it is on the outbound views, not here. The outside party's hash is never
    // selected; via / dial_in / busy_with through to_jsonb (INV-63).
    var sql = 'WITH k AS (SELECT c.call_id, c.call_date, c.call_start, c.direction, c.side, c.outcome, c.ring_sec, c.talk_sec, '
      + 'COALESCE(c.in_window, TRUE) AS iw, c.other_name, c.other_ext, to_jsonb(c) AS x FROM direct_calls c '
      + 'WHERE c.agent_name = ' + directCallSqlLit_(agentName) + ' AND ' + win
      + " AND NOT (c.direction = 'out' AND c.side IS DISTINCT FROM 'int')" + exc + ') '
      + "SELECT json_build_object('total', (SELECT count(*) FROM k), 'after', (SELECT count(*) FROM k WHERE NOT iw), "
      + "'hours', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT substring(call_start from '^[0-9]{1,2}')::int AS h, outcome, count(*) AS n "
      +   "FROM k WHERE direction = 'in' AND iw GROUP BY 1, 2) t), "
      + "'who', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT other_name AS name, other_ext AS ext, direction, outcome, count(*) AS n "
      +   "FROM k WHERE side = 'int' AND iw GROUP BY 1, 2, 3, 4) t), "
      + "'rows', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT to_char(call_date, 'YYYY-MM-DD') AS d, call_start, direction, side, outcome, "
      +   "ring_sec, talk_sec, iw AS in_window, other_name, other_ext, x->>'via' AS via, x->>'dial_in' AS dial_in, x->>'busy_with' AS busy_with "
      +   'FROM k ORDER BY call_date DESC, call_start DESC, call_id LIMIT ' + (IR_DIRECT_LIST_MAX_ + 1) + ') t), '
      + "'dates', (SELECT COALESCE(json_agg(DISTINCT to_char(c.call_date, 'YYYY-MM-DD')), '[]') FROM direct_calls c WHERE " + win + '), '
      + "'start', (SELECT to_char(min(call_date), 'YYYY-MM-DD') FROM direct_calls))::text AS j";
    var stmt = conn.createStatement();
    try { stmt.setQueryTimeout(30); } catch (eT) { /* best-effort bound */ }
    var rs = stmt.executeQuery(sql);
    var j = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct');
    rs.close(); stmt.close();
    var o = j ? JSON.parse(j) : null;
    if (!o) return out;
    var raw = o.rows || [];
    out.truncated = raw.length > IR_DIRECT_LIST_MAX_;
    raw = raw.slice(0, IR_DIRECT_LIST_MAX_);
    // The labels are the agent panel's own (agentDayDirect_), so a call reads
    // the same in both places. No call id: this list has no path drill.
    var main = raw.some(function (r) { return r && r.via; }) ? agentDayMainLines_(conn, q.to, 'direct') : null;
    var shaped = agentDayDirect_({ available: true, direct: raw, directStart: o.start || null, mainLines: main }, agentName, q.to).rows;
    out.rows = shaped.map(function (r, i) {
      delete r.callId;
      r.date = raw[i].d;
      return r;
    });
    out.total = Number(o.total) || 0;
    out.afterHours = Number(o.after) || 0;
    out.hours = irDirectHours_(o.hours);
    out.colleagues = irDirectColleagues_(o.who);
    out.captureStart = o.start || null;
    var have = {};
    (o.dates || []).forEach(function (d) { have[d] = true; });
    out.days = Object.keys(have).length;
    out.missingDays = Object.keys(historyDates || {}).filter(function (d) {
      return !have[d] && !(typeof exceptionDayFor_ === 'function' && exceptionDayFor_(d, q.dept));
    }).length;
    out.available = true;
  } catch (e) {
    Logger.log('irDirectCalls_: ' + (e && e.message ? e.message : e));
    if (typeof perCallReadFailed_ === 'function') perCallReadFailed_('direct', e);
  }
  return out;
}

/** The Individual Report's Direct calls section. See the file header. */
function getIndividualDirect(req) {
  setExceptionIncludeFromReq_(req);   // #81: an ADMIN's "include exception days" (else off)
  var t0 = Date.now();
  var user = resolveUser_(Session.getActiveUser().getEmail());
  assertManagerOrAdmin_(user);
  var dept = String((req && req.department) || '').trim();
  if (!dept) throw new Error('Department is required.');
  assertDeptAccess_(user, dept);
  var from = String((req && req.from) || '').trim();
  var to = String((req && req.to) || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  assertReportRangeCap_(from, to);   // SEC-1
  var access = agentDayDirectAccess_(user);
  if (!access.released && user.role !== 'admin') throw new Error('The Direct Calls report is admin-only while it is being vetted.');   // #98 speaks first
  if (access.paused) throw new Error(reportPausedMessage_('direct'));   // RP-1 (#99)

  var onRoster = {}, seen = {}, names = [], offRoster = [];
  (getRosterForDepartment_(dept).names || []).forEach(function (n) { onRoster[n] = true; });
  ((req && Array.isArray(req.agents)) ? req.agents : []).forEach(function (a) {
    var n = String(a || '').trim();
    if (!n || seen[n]) return;
    seen[n] = true;
    (onRoster[n] ? names : offRoster).push(n);
  });
  if (!names.length && !offRoster.length) throw new Error('Select at least one agent.');

  // The Individual Report's own 12-month trend window (INV-29), so the two
  // sets of month labels line up.
  var noon = function (iso) { var p = iso.split('-'); return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0); };
  var trendStart = computeTrendStartDate_(noon(from), noon(to));
  var monthKeys = generateMonthList_(trendStart, noon(to));
  var trendFrom = Utilities.formatDate(trendStart, TZ, 'yyyy-MM-dd');
  var out = {
    meta: { department: dept, from: from, to: to, trendFrom: trendFrom, available: false, fallbackSource: null,
      historyStart: null, dataThrough: null, clampedTo: null, noDataInRange: false, missingDates: [], missingCount: 0,
      exceptionDays: exceptionDaysNoteFor_(from, to, dept), agents: names, offRoster: offRoster,
      listMax: IR_DIRECT_LIST_MAX_, computeMs: 0 },
    months: monthKeys.map(function (m) {
      var p = m.split('-');
      return Utilities.formatDate(new Date(Number(p[0]), Number(p[1]) - 1, 1), TZ, 'MMM, yy');
    }),
    agents: [], calls: null,
  };
  if (!names.length) { out.meta.available = true; out.meta.computeMs = Date.now() - t0; return out; }

  var q = { from: from, to: to, trendFrom: trendFrom, dept: dept, names: names };
  var conn = null;
  try {
    try { conn = getDashboardNeonConn_(); } catch (eC) { conn = null; }
    var hist = irDirectHistoryNeon_(conn, q);
    if (!hist) {
      hist = irDirectHistorySheet_(q);
      if (hist) out.meta.fallbackSource = 'sheet';
    }
    if (hist) {
      var noData = !hist.max || hist.max < from;
      var end = (!noData && hist.max < to) ? hist.max : to;   // INV-65: the source's own last day
      out.meta.available = true;
      out.meta.historyStart = hist.start;
      out.meta.dataThrough = hist.max;
      out.meta.clampedTo = end === to ? null : end;
      out.meta.noDataInRange = noData;
      // Days before the records begin are named by historyStart, not listed
      // one by one as missing.
      if (!noData) {
        var gapFrom = (hist.start && hist.start > from) ? hist.start : from;
        var gaps = dcMissingWorkdays_(gapFrom, end, hist.dates, dcHolidayFn_({ dept: dept, companyView: false }));
        out.meta.missingDates = gaps.dates;
        out.meta.missingCount = gaps.count;
      }
      out.agents = irDirectFold_(names, hist.win, hist.trend, monthKeys, hist.months);
    }
    if (names.length === 1 && !offRoster.length) out.calls = irDirectCalls_(conn, names[0], q, hist ? hist.dates : null);
  } finally {
    if (conn) { try { conn.close(); } catch (e2) {} }
  }
  out.meta.computeMs = Date.now() - t0;
  return out;
}
