// ============================================================================
// ringCentralApi.js -- G1m: what can the RingCentral API give this project?
// (cutover batch R1; docs/ringcentral-migration-plan.md §2).
//
// READ-ONLY, and so is findRingCentralTestCalls() at the end of this file (which
// days hold an example of each staged call). probeRingCentralApi() signs in, asks four questions, logs the
// answers and signs out. It writes no sheet, no property and no Neon row, and
// changes nothing in RingCentral.
//
//   1. Can we sign in, and with which permissions?
//   2. Do RingCentral's user / queue names and extensions match the roster and
//      Dept Config?
//   3. What do a day's calls look like in the Detailed call log -- above all,
//      is a caller who hangs up in the queue BEFORE any phone rings in it?
//   4. Are RingCentral's own totals (Analytics) readable, for the dry run?
//
// Endpoints, permissions and field names come from RingCentral's published SDK
// (@rc-ex/core 1.8.6); the probe is what tests them against the live account.
//
// PHI: responses hold callers' numbers and names. They live in memory for the
// run only; the report prints kinds, counts and seconds. Names printed are
// RingCentral's own user and queue names.
//
// Setup (Operator State #108): RC_CLIENT_ID, RC_CLIENT_SECRET and RC_JWT in this
// project's Script Properties. The app needs only Read Call Log, Read Accounts
// and Analytics -- never an Edit permission.
// ============================================================================

var RC_API_BASE_ = 'https://platform.ringcentral.com';
var RC_API_LOG_PER_PAGE_ = 250;
var RC_API_LOG_MAX_PAGES_ = 4;     // the call log is RingCentral's "Heavy" rate group
var RC_API_MAX_WAIT_S_ = 60;       // longest Retry-After honored, once per request

// RingCentral extension type -> what the report calls it. 'Department' is a call queue.
var RC_API_KIND_ = {
  Department: 'QUEUE', User: 'USER', DigitalUser: 'USER', VirtualUser: 'USER', FlexibleUser: 'USER', Limited: 'USER',
  IvrMenu: 'MENU', Voicemail: 'VOICEMAIL', Announcement: 'ANNOUNCEMENT'
};

/** An error message with every credential and long number taken out. */
function rcApiSafeError_(msg, creds) {
  var s = String(msg == null ? '' : msg);
  Object.keys(creds || {}).forEach(function (k) { if (creds[k]) s = s.split(creds[k]).join('[secret]'); });
  return rcSafeText_(s, 200);
}

/** Read + trim the three credentials. { creds, missing: [names] }. */
function rcApiCreds_() {
  var p = PropertiesService.getScriptProperties();
  var creds = {
    id: rcStr_(p.getProperty('RC_CLIENT_ID')),
    secret: rcStr_(p.getProperty('RC_CLIENT_SECRET')),
    jwt: rcStr_(p.getProperty('RC_JWT'))
  };
  var missing = [];
  if (!creds.id) missing.push('RC_CLIENT_ID');
  if (!creds.secret) missing.push('RC_CLIENT_SECRET');
  if (!creds.jwt) missing.push('RC_JWT');
  return { creds: creds, missing: missing };
}

/**
 * One request. Never throws: { ok, code, json, error }. A 429 waits for its
 * Retry-After (up to a minute) and is tried once more.
 */
function rcApiCall_(session, method, path, body) {
  var opts = { method: method, muteHttpExceptions: true, headers: { Authorization: session.auth, Accept: 'application/json' } };
  if (body && body.form) opts.payload = body.form;
  if (body && body.json) { opts.contentType = 'application/json'; opts.payload = JSON.stringify(body.json); }
  for (var attempt = 0; ; attempt++) {
    var res;
    try { res = UrlFetchApp.fetch(RC_API_BASE_ + path, opts); }
    catch (e) { return { ok: false, code: 0, json: null, error: rcApiSafeError_(e && e.message, session.creds) }; }
    var code = res.getResponseCode(), json = null;
    try { json = JSON.parse(res.getContentText() || 'null'); } catch (pe) { json = null; }
    if (code >= 200 && code < 300) return { ok: true, code: code, json: json, error: '' };
    if (code === 429 && attempt === 0) {
      var h = res.getHeaders() || {}, wait = Number(h['Retry-After'] || h['retry-after'] || RC_API_MAX_WAIT_S_);
      if (wait <= RC_API_MAX_WAIT_S_) { Utilities.sleep((wait + 1) * 1000); continue; }
    }
    var j = json || {};
    return { ok: false, code: code, json: json,
             error: 'HTTP ' + code + ' ' + rcApiSafeError_([j.errorCode || j.error, j.message || j.error_description].filter(Boolean).join(': '), session.creds) };
  }
}

/** Every page of a paged GET, up to maxPages. { ok, records, total, error }. */
function rcApiPages_(session, path, maxPages) {
  var out = [], total = null;
  for (var page = 1; page <= maxPages; page++) {
    var r = rcApiCall_(session, 'get', path + '&page=' + page);
    if (!r.ok) return { ok: false, records: out, total: total, error: r.error };
    var recs = (r.json && r.json.records) || [], pg = (r.json && r.json.paging) || {};
    out = out.concat(recs);
    if (pg.totalElements != null) total = pg.totalElements;
    // The call log may not state a total: a short page is then the end.
    if (pg.totalPages != null ? page >= pg.totalPages : recs.length < (pg.perPage || recs.length + 1)) return { ok: true, records: out, total: total, complete: true, error: '' };
  }
  return { ok: true, records: out, total: total, complete: false, error: '' };
}

// The account also carries a sister company (owner, 2026-12-28): UDC = Universal Dialysis Center.
var RC_API_SISTER_RE_ = /^UDC([_\s\-]|$)/i;
// Legs that are not a person's phone ringing: a routing step, or the caller's own outgoing side.
var RC_API_NOT_A_RING_ = { Accept: true, SipToPstnMetered: true, SipToPstnUnmetered: true };
var RC_API_FORWARD_ = { FindMe: true, FollowMe: true };

/**
 * PURE. What happened on one Detailed call record. A sister company's call is
 * known by RingCentral's OWN extension name, never by a caller's name.
 */
function rcApiCallFacts_(c, extById) {
  var legs = c.legs || [], ext = function (id) { return id != null ? extById[String(id)] : null; };
  var kind = function (x) { return x ? RC_API_KIND_[x.type] || 'other' : ''; };
  var f = { sister: false, queue: false, menu: false, user: false, rings: [], warm: false, blind: false,
            fax: /fax/i.test(rcStr_(c.result)), internal: false };
  [c].concat(legs).forEach(function (x) {
    [ext((x.from || {}).extensionId), ext((x.to || {}).extensionId), ext((x.extension || {}).id)].forEach(function (e) {
      if (!e) return;
      if (RC_API_SISTER_RE_.test(rcStr_(e.name))) f.sister = true;
      var k = kind(e);
      if (k === 'QUEUE') f.queue = true; else if (k === 'MENU') f.menu = true; else if (k === 'USER') f.user = true;
    });
    if (x.transferee || x.transferTarget) f.warm = true;
    else if (x.legType === 'TransferCall' || x.action === 'Transfer') f.blind = true;
  });
  if (f.warm) f.blind = false;
  f.internal = kind(ext((c.from || {}).extensionId)) === 'USER' && kind(ext((c.to || {}).extensionId)) === 'USER';
  if (c.direction === 'Inbound') legs.forEach(function (l) {
    if (RC_API_NOT_A_RING_[l.legType] || l.result === 'IP Phone Offline') return;   // offline = the device never rang
    var who = [(l.extension || {}).id, (l.from || {}).extensionId, (l.to || {}).extensionId].filter(function (id) { return kind(ext(id)) === 'USER'; })[0];
    if (who == null) return;
    f.rings.push({ user: String(who), connected: l.result === 'Call connected' || l.result === 'Accepted', forwarded: !!RC_API_FORWARD_[l.legType] });
  });
  f.answered = f.rings.some(function (r) { return r.connected; });
  f.lost = c.result === 'Missed' || c.result === 'Abandoned';
  return f;
}

/** PURE. The fax-error calls as counts only: how many callers, how many of our numbers. No number is printed. */
function rcApiFaxText_(calls) {
  if (!calls.length) return '';
  var tally = function (side) {
    var m = {};
    calls.forEach(function (c) { var k = rcStr_((c[side] || {}).phoneNumber || (c[side] || {}).extensionId) || 'withheld'; m[k] = (m[k] || 0) + 1; });
    var v = Object.keys(m).map(function (k) { return m[k]; }).sort(function (a, b) { return b - a; });
    return { n: v.length, top: v[0] };
  };
  var a = tally('from'), b = tally('to');
  return '  Fax calls: ' + calls.length + ', from ' + a.n + ' different caller(s) (the busiest made ' + a.top
    + '), to ' + b.n + ' different number(s) (the busiest got ' + b.top + ').';
}

/** PURE. RingCentral's users / queues against the roster and the known queue names. */
function rcApiNameReport_(exts, look) {
  var users = [], queues = [], other = {}, userStatus = {};
  (exts || []).forEach(function (x) {
    var kind = RC_API_KIND_[x.type] || x.type || 'Unknown', st = x.status || 'Enabled';
    if (kind === 'USER') userStatus[st] = (userStatus[st] || 0) + 1;
    // A NotActivated user is a person set up for the cutover: check the name now.
    if (st !== 'Enabled' && !(kind === 'USER' && st === 'NotActivated')) return;
    if (kind === 'USER') users.push(x); else if (kind === 'QUEUE') queues.push(x); else other[kind] = (other[kind] || 0) + 1;
  });
  var L = ['NAMES: ' + users.length + ' users, ' + queues.length + ' queues'
    + Object.keys(other).sort().map(function (k) { return ', ' + other[k] + ' ' + rcSafeText_(k); }).join('')];
  L.push('  Users by status: ' + (Object.keys(userStatus).sort().map(function (k) { return rcSafeText_(k) + ' ' + userStatus[k]; }).join(', ') || 'none')
    + '. Enabled and NotActivated users are compared with the roster below.');
  var cap = function (list) { return list.length ? list.slice(0, 80).join('; ') + (list.length > 80 ? '; …' : '') : 'none'; };
  var nm = function (x) { return rcSafeText_(x.name || '(no name)', 60); };
  var badQ = queues.filter(function (q) { return !look.isQueue(rcStr_(q.name)); }).map(nm);
  L.push('  Queues NOT recognized by this project (' + badQ.length + '): ' + cap(badQ));
  L.push('  Queues recognized: ' + cap(queues.filter(function (q) { return look.isQueue(rcStr_(q.name)); }).map(nm)));
  var out = { userStatus: userStatus, unknownQueues: badQ, unknownUsers: [], missingRoster: [], extDiffers: [] };
  if (!look.rosterRead) {
    L.push('  The roster could not be read, so users were not checked.');
  } else {
    var seen = {};
    users.forEach(function (u) {
      var c = look.canonical(rcStr_(u.name));
      if (!look.roster.names[c]) { out.unknownUsers.push(nm(u)); return; }
      seen[c] = true;
      var exts1 = look.roster.extsOfName[c] || [];
      if (u.extensionNumber && exts1.indexOf(String(u.extensionNumber)) === -1) out.extDiffers.push(nm(u) + ' (now ' + rcStr_(u.extensionNumber) + ')');
    });
    out.missingRoster = Object.keys(look.roster.names).filter(function (n) { return !seen[n]; }).sort();
    L.push('  Users not on the roster (' + out.unknownUsers.length + '): ' + cap(out.unknownUsers));
    L.push('  Roster names with no RingCentral user (' + out.missingRoster.length + '; former staff are expected here): ' + cap(out.missingRoster));
    L.push('  Users whose RingCentral extension is not in their roster cell (' + out.extDiffers.length + '): ' + cap(out.extDiffers));
  }
  out.text = L.join('\n');
  return out;
}

/** PURE. Call shapes of a Detailed call log. `extById`: { id: extension record }. */
function rcApiCallReport_(records, extById) {
  var kindOf = function (p) {
    if (!p) return 'nobody';
    var x = p.extensionId != null ? extById[String(p.extensionId)] : null;
    if (x) return RC_API_KIND_[x.type] || rcSafeText_(x.type) || 'Unknown';
    if (p.extensionId != null || p.extensionNumber) return 'unlisted extension';
    return p.phoneNumber ? 'full number' : p.name ? 'name only' : 'nobody';
  };
  var shapes = {}, queueCalls = 0, noUser = 0, noUserResults = {}, noLegs = 0, all = records || [], fax = [];
  records = all.filter(function (c) {
    var f = rcApiCallFacts_(c, extById);
    if (f.sister) return false;
    if (f.fax) fax.push(c);
    return true;
  });
  var has = { telephonySessionId: 0, transferee: 0, transferTarget: 0, durationMs: 0 }, zones = {};
  records.forEach(function (c) {
    var legs = c.legs || [], kinds = {};
    if (!legs.length) noLegs++;
    Object.keys(has).forEach(function (k) { if (c[k] != null || legs.some(function (l) { return l[k] != null; })) has[k]++; });
    var z = /(Z|[+\-]\d{2}:?\d{2})$/.exec(rcStr_(c.startTime));
    zones[z ? z[1] : 'none'] = (zones[z ? z[1] : 'none'] || 0) + 1;
    var line = function (x) {
      var f = kindOf(x.from), t = kindOf(x.to);
      kinds[f] = true; kinds[t] = true;
      if (x.extension && x.extension.id != null) {
        var own = extById[String(x.extension.id)];
        if (own) kinds[RC_API_KIND_[own.type] || 'other'] = true;
      }
      return rcSafeText_(x.direction) + ' ' + rcSafeText_(x.action) + ' from [' + f + '] to [' + t + '] -> '
        + (rcSafeText_(x.result) || '(no result)') + (x.reason ? ' (' + rcSafeText_(x.reason) + ')' : '')
        + (x.delegationType ? ' ' + rcSafeText_(x.delegationType) : '');
    };
    var key = 'call ' + line(c) + legs.map(function (l) {
      return '\nleg' + (l.master ? '*' : '') + ' ' + rcSafeText_(l.legType) + ' ' + line(l)
        + (l.extension && extById[String(l.extension.id)] ? ' on ' + (RC_API_KIND_[extById[String(l.extension.id)].type] || 'other') : '');
    }).join('');
    if (kinds.QUEUE) {
      queueCalls++;
      // "Accepted" with no person is a call that ended in a menu; a fax error is not a caller hanging up.
      if (!kinds.USER && (c.result === 'Missed' || c.result === 'Abandoned')) { noUser++; var res = rcSafeText_(c.result) || '(no result)'; noUserResults[res] = (noUserResults[res] || 0) + 1; }
    }
    var sh = shapes[key] = shapes[key] || { key: key, n: 0, c: c };
    sh.n++;
  });
  var list = Object.keys(shapes).map(function (k) { return shapes[k]; }).sort(function (a, b) { return b.n - a.n; });
  var n = records.length, L = [];
  if (all.length > n) L.push('Sister-company calls left out (a UDC queue or user on the call): ' + (all.length - n) + '.');
  L.push('CALL LOG: ' + n + ' calls read; ' + noLegs + ' with no legs. Time zone suffix on start times: '
    + (Object.keys(zones).sort().join(', ') || 'n/a') + '.');
  L.push('  Fields present on: ' + Object.keys(has).map(function (k) { return k + ' ' + has[k]; }).join(', ') + '.');
  if (fax.length) L.push(rcApiFaxText_(fax));
  L.push('  Calls that touch a queue: ' + queueCalls + '; of those, missed with NO user on any leg (hung up before a phone rang): '
    + noUser + (noUser ? ' -- ' + Object.keys(noUserResults).sort().map(function (k) { return k + ' ' + noUserResults[k]; }).join(', ') : ''));
  L.push('  SHAPES (' + list.length + '), most common first (* = the main leg; the example line gives seconds only):');
  list.slice(0, RC_MAX_SHAPES_).forEach(function (sh, i) {
    L.push('  #' + (i + 1) + ' -- ' + sh.n + ' call(s)');
    L.push('    ' + sh.key.replace(/\n/g, '\n    '));
    var t0 = Date.parse(sh.c.startTime);
    L.push('    example: call ' + (sh.c.duration == null ? '?' : sh.c.duration) + 's' + (sh.c.legs || []).map(function (l) {
      var at = Math.round((Date.parse(l.startTime) - t0) / 1000);
      return ' | leg +' + (isNaN(at) ? '?' : at) + 's ' + (l.duration == null ? '?' : l.duration) + 's';
    }).join(''));
  });
  if (list.length > RC_MAX_SHAPES_) L.push('  … and ' + (list.length - RC_MAX_SHAPES_) + ' rarer shape(s) not listed.');
  return { text: L.join('\n'), calls: n, shapes: list.length, queueCalls: queueCalls, queueNoUser: noUser };
}

/** [start, end) of a Central calendar day as UTC ISO strings (this project's script zone is Central). */
function rcApiDayRange_(iso) {
  var p = iso.split('-').map(Number);
  return { from: new Date(p[0], p[1] - 1, p[2]).toISOString(), to: new Date(p[0], p[1] - 1, p[2] + 1).toISOString() };
}

/** Sign in with the JWT. A session { auth, creds, scope, signOut() }, or null after saying why. */
function rcApiSignIn_(title, creds) {
  creds.basic = Utilities.base64Encode(creds.id + ':' + creds.secret);
  var basic = { creds: creds, auth: 'Basic ' + creds.basic };
  var tok = rcApiCall_(basic, 'post', '/restapi/oauth/token',
    { form: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: creds.jwt } });
  var token = tok.ok && tok.json && tok.json.access_token;
  if (!token) {
    hpSay_(title, 'SIGN-IN FAILED: ' + (tok.error || 'no token returned')
      + '\nCheck that the app uses JWT sign-in, is a Production app, and that all three values are from the same app.');
    return null;
  }
  creds.token = token;   // so an error message can never carry it
  return { creds: creds, auth: 'Bearer ' + token, scope: rcSafeText_(tok.json.scope, 300),
    signOut: function () { rcApiCall_(basic, 'post', '/restapi/oauth/revoke', { form: { token: token } }); } };   // best effort: it expires by itself
}

/** CDR Tools -> RingCentral -> "Check API access (read-only)…". Also editor-runnable: probeRingCentralApi('2026-12-28'). */
function probeRingCentralApi(dateIso) {
  var title = 'RingCentral API check';
  var got = rcApiCreds_();
  if (got.missing.length) {
    hpSay_(title, 'Not set in this project\'s Script Properties: ' + got.missing.join(', ')
      + '.\nThe set-up steps are in docs/operator-state.md, item 108.');
    return null;
  }
  var iso = /^\d{4}-\d{2}-\d{2}$/.test(rcStr_(dateIso)) ? rcStr_(dateIso) : '';
  if (!iso) {
    try {
      var ui = SpreadsheetApp.getUi();
      var ans = ui.prompt(title, 'Which day\'s calls should it look at (YYYY-MM-DD)? Pick the day of the test calls. Blank = yesterday.', ui.ButtonSet.OK_CANCEL);
      if (ans.getSelectedButton() !== ui.Button.OK) return null;
      iso = rcStr_(ans.getResponseText());
      if (iso && !/^\d{4}-\d{2}-\d{2}$/.test(iso)) { ui.alert('Invalid format. Use YYYY-MM-DD, or leave it blank.'); return null; }
    } catch (uiErr) { iso = ''; }
  }
  if (!iso) iso = rcWallIso_(rcNowWallMs_() - 86400000);

  var out = { signIn: false, extensions: false, callLog: false, analytics: false }, L = [];
  var s = rcApiSignIn_(title, got.creds);
  if (!s) return out;
  out.signIn = true;
  L.push('SIGN-IN: ok. Permissions granted: ' + (s.scope || 'not stated'));
  try {
    var look = rcLiveLookups_();
    var ex = rcApiPages_(s, '/restapi/v1.0/account/~/extension?perPage=1000', 10);
    out.extensions = ex.ok;
    L.push('');
    L.push(ex.ok ? rcApiNameReport_(ex.records, look).text : 'NAMES: not readable -- ' + ex.error);
    var extById = {};
    ex.records.forEach(function (x) { extById[String(x.id)] = x; });

    var day = rcApiDayRange_(iso);
    var cl = rcApiPages_(s, '/restapi/v1.0/account/~/call-log?view=Detailed&type=Voice&perPage=' + RC_API_LOG_PER_PAGE_
      + '&dateFrom=' + encodeURIComponent(day.from) + '&dateTo=' + encodeURIComponent(day.to), RC_API_LOG_MAX_PAGES_);
    out.callLog = cl.ok;
    L.push('');
    if (cl.ok || cl.records.length) {
      L.push('Day: ' + iso + ' (Central).' + (cl.complete ? '' : ' ONLY PART OF THE DAY was read' + (cl.total != null ? ' (of ' + cl.total + ' calls)' : '') + '.')
        + (cl.ok ? '' : ' Stopped: ' + cl.error));
      if (!ex.ok) L.push('(Queue / user kinds are unknown below: the extension list was not readable.)');
      var rep = rcApiCallReport_(cl.records, extById);
      out.queueNoUser = rep.queueNoUser;
      L.push(rep.text);
    } else L.push('CALL LOG: not readable -- ' + cl.error);

    var an = rcApiCall_(s, 'post', '/analytics/calls/v1/accounts/~/aggregation/fetch?page=1&perPage=200', { json: {
      grouping: { groupBy: 'Queues' },
      timeSettings: { timeZone: 'America/Chicago', timeRange: { timeFrom: day.from, timeTo: day.to } },
      responseOptions: { counters: { allCalls: { aggregationType: 'Sum' } } }
    } });
    out.analytics = an.ok;
    L.push('');
    L.push(an.ok ? 'TOTALS (Analytics): readable, ' + (((an.json || {}).data || {}).records || []).length + ' queue(s) returned.'
      : 'TOTALS (Analytics): not readable -- ' + an.error);
  } finally {
    s.signOut();
  }
  L.push('');
  L.push('VERDICT: names ' + (out.extensions ? 'yes' : 'NO') + ', call log ' + (out.callLog ? 'yes' : 'NO')
    + ', totals ' + (out.analytics ? 'yes' : 'NO') + '.');
  hpSay_(title, L.join('\n'));
  return out;
}

// ---- Find test calls by date ---------------------------------------------------

var RC_API_FIND_DAYS_ = 30, RC_API_FIND_MAX_DAYS_ = 60;
var RC_API_FIND_PER_PAGE_ = 1000, RC_API_FIND_MAX_PAGES_ = 8;

/** The staged calls R2 needs an example of (migration plan section 6). `t(c, f)`: does this call show it? */
var RC_API_SCENARIOS_ = [
  ['One person\'s phone rang, another person answered', function (c, f) {
    return f.rings.some(function (a) { return a.connected && f.rings.some(function (b) { return !b.connected && b.user !== a.user; }); }); }],
  ['Answered on a RingCentral phone or app (not forwarded)', function (c, f) { return f.rings.some(function (r) { return r.connected && !r.forwarded; }); }],
  ['Answered on a forwarded outside number', function (c, f) { return f.rings.some(function (r) { return r.connected && r.forwarded; }); }],
  ['Hung up in a queue while a phone rang', function (c, f) { return f.queue && f.lost && f.rings.length > 0 && !f.answered; }],
  ['Hung up in a queue before any phone rang', function (c, f) { return f.queue && f.lost && !f.user; }],
  ['Warm transfer', function (c, f) { return f.warm; }],
  ['Blind transfer', function (c, f) { return f.blind; }],
  ['Outgoing call, answered', function (c, f) { return c.direction === 'Outbound' && !f.internal && c.result === 'Call connected'; }],
  ['Outgoing call, not answered', function (c, f) { return c.direction === 'Outbound' && !f.internal && c.result !== 'Call connected'; }],
  ['Direct call that went to voicemail', function (c, f) { return c.result === 'Voicemail' && !f.queue; }],
  ['One user called another user', function (c, f) { return f.internal; }],
  ['Phone menu used', function (c, f) { return f.menu; }]
];

/** PURE. Which days hold an example of each staged call. Counts, dates and times only. */
function rcApiScenarioReport_(records, extById, wallOf) {
  var n = 0, sister = 0, fax = 0, hits = RC_API_SCENARIOS_.map(function () { return {}; });
  (records || []).forEach(function (c) {
    var f = rcApiCallFacts_(c, extById);
    if (f.sister) { sister++; return; }
    if (f.fax) { fax++; return; }
    n++;
    var wall = wallOf(c.startTime), day = wall.slice(0, 10);
    RC_API_SCENARIOS_.forEach(function (sc, i) {
      if (!sc[1](c, f)) return;
      var d = hits[i][day] = hits[i][day] || { n: 0, at: wall.slice(11, 16) };
      d.n++;
      if (wall.slice(11, 16) < d.at) d.at = wall.slice(11, 16);
    });
  });
  var missing = [], L = ['Calls looked at: ' + n + '. Left out: ' + sister + ' sister-company (UDC), ' + fax + ' fax.', ''];
  RC_API_SCENARIOS_.forEach(function (sc, i) {
    var days = Object.keys(hits[i]).sort().reverse();
    if (!days.length) missing.push(sc[0]);
    L.push((days.length ? 'FOUND    ' : 'MISSING  ') + sc[0] + (days.length ? ': ' + days.slice(0, 5).map(function (d) {
      return d + ' (' + hits[i][d].n + ', first at ' + hits[i][d].at + ')';
    }).join('; ') + (days.length > 5 ? '; and ' + (days.length - 5) + ' more day(s)' : '') : ''));
  });
  L.push('', 'Not checkable here: a caller hanging up while on hold. The call log has no hold time.');
  return { text: L.join('\n'), missing: missing, calls: n, sister: sister, fax: fax };
}

/**
 * CDR Tools -> RingCentral -> "Find test calls by date (read-only)…". Reads the
 * last N days of the call log and says which staged calls exist, and when.
 */
function findRingCentralTestCalls(daysBack) {
  var title = 'RingCentral test calls';
  var got = rcApiCreds_();
  if (got.missing.length) {
    hpSay_(title, 'Not set in this project\'s Script Properties: ' + got.missing.join(', ') + '.');
    return null;
  }
  var days = Number(daysBack) || 0;
  if (!days) {
    try {
      var ui = SpreadsheetApp.getUi();
      var ans = ui.prompt(title, 'How many days back should it look (1-' + RC_API_FIND_MAX_DAYS_ + ')? Blank = ' + RC_API_FIND_DAYS_ + '.', ui.ButtonSet.OK_CANCEL);
      if (ans.getSelectedButton() !== ui.Button.OK) return null;
      days = Number(rcStr_(ans.getResponseText()) || RC_API_FIND_DAYS_);
    } catch (uiErr) { days = RC_API_FIND_DAYS_; }
  }
  if (!(days >= 1 && days <= RC_API_FIND_MAX_DAYS_) || days % 1) { hpSay_(title, 'Enter a whole number of days, 1 to ' + RC_API_FIND_MAX_DAYS_ + '.'); return null; }

  var s = rcApiSignIn_(title, got.creds);
  if (!s) return null;
  var ex, cl, now = rcNowWallMs_(), from = rcWallIso_(now - days * 86400000), today = rcWallIso_(now);
  try {
    ex = rcApiPages_(s, '/restapi/v1.0/account/~/extension?perPage=1000', 10);
    if (ex.ok) cl = rcApiPages_(s, '/restapi/v1.0/account/~/call-log?view=Detailed&type=Voice&perPage=' + RC_API_FIND_PER_PAGE_
      + '&dateFrom=' + encodeURIComponent(rcApiDayRange_(from).from) + '&dateTo=' + encodeURIComponent(rcApiDayRange_(today).to), RC_API_FIND_MAX_PAGES_);
  } finally { s.signOut(); }
  // Without the extension list no queue, person or sister-company call can be told apart.
  if (!ex.ok) { hpSay_(title, 'The extension list is not readable -- ' + ex.error); return null; }
  if (!cl.ok && !cl.records.length) { hpSay_(title, 'The call log is not readable -- ' + cl.error); return null; }
  var extById = {};
  ex.records.forEach(function (x) { extById[String(x.id)] = x; });
  var rep = rcApiScenarioReport_(cl.records, extById, function (t) { return Utilities.formatDate(new Date(t), 'America/Chicago', 'yyyy-MM-dd HH:mm'); });
  hpSay_(title, from + ' to ' + today + ' (Central).'
    + (cl.ok && cl.complete ? '' : ' ONLY PART OF THIS RANGE was read, so MISSING may be wrong' + (cl.error ? ' (' + cl.error + ')' : '; try fewer days') + '.')
    + '\n' + rep.text);
  return rep;
}
