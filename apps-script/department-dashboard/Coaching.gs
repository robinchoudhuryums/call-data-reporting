/**
 * Coaching / queue-member turnover suggestions — Phase 1 (ENGINE, DARK).
 *
 * Owner-ratified rules (2026-08): flag an agent for a manager conversation
 * ("meet with them or adjust the queue assignment") when, over the trailing
 * COACHING_WINDOW_WORKDAYS_ working days (holiday-aware):
 *   1. they answer less than COACHING_MAX_TEAM_RATIO_ AS OFTEN as their
 *      teammates (agentRate < ratio × teamRate), AND
 *   2. they are at least COACHING_BEHIND_TEAM_PTS_ points behind the team's
 *      aggregate answer rate (relative — an agent matching a struggling team
 *      is a team problem, not a person problem), AND
 *   3. they missed at least COACHING_MIN_MISSED_ rings in the window (volume
 *      gate — a 3-of-5 day means nothing).
 *
 * WHY THE HEADLINE GATE IS A RATIO, NOT AN ABSOLUTE FLOOR (owner ruling after
 * the first live preview): this is RING-level data — one queue call rings
 * several agents and only one can answer — so an individual's answer rate is
 * bounded by ring density, not effort. Measured team aggregates here run
 * 17-49%, so ANY fixed floor near 50% is above every agent in every dept and
 * filters nothing, while a 5-point gap off a 39% team average is ordinary
 * ring-distribution luck. The ratio self-adjusts per dept and states plainly
 * what a manager needs to hear: "answering less than half as often as the
 * rest of the team." COACHING_BEHIND_TEAM_PTS_ stays as an absolute FLOOR
 * beneath it, so a very low team rate (where half of small is still small)
 * can't manufacture flags out of noise.
 *
 * Population/fairness rules inherited from computeSummary_(dept, …, 'roster'):
 * roster agents only (no floaters, INV-53), INV-23 sentinels excluded, and —
 * when QUEUE_SPLIT_SCOPE=dept — per-agent figures narrowed to the dept's own
 * queues, so a crossover agent is judged on this dept's calls only.
 * TEAM_AVG_EXCLUDES (managers on the roster) are excluded from BOTH the team
 * aggregate and candidacy — flagging a manager for coaching is noise.
 *
 * Phase 1 ships NO delivery: `previewCoachingFlags` is an admin-only,
 * read-only RPC (INV-01-clean — no sheet writes, no email) so the owner can
 * watch flag quality across all depts before any manager sees one. Delivery
 * (admin email first, then managers behind a COACHING_ENABLED flag, plus the
 * SEPARATE coaching worklist — owner: never mixed into customer-account
 * Escalations) is Phase 3.
 */

var COACHING_WINDOW_WORKDAYS_  = 10;    // "2 weeks" = 10 working days
var COACHING_MAX_TEAM_RATIO_   = 0.5;   // headline gate: < half the team's answer rate
var COACHING_BEHIND_TEAM_PTS_  = 5;     // absolute floor beneath the ratio
var COACHING_MIN_MISSED_       = 20;    // volume gate (missed rings in window)

// ── Per-department gates (owner plan Step 5b, 2026-10-16) ─────────────────
//
// The three gates above are now the COMPANY DEFAULTS. An admin may set any of
// them per department (`COACHING_DEPT_RULES`, Script Property, JSON
// `{ "<dept>": { "maxTeamRatioPct": 60, "behindPts": 4, "minMissed": 15 } }`,
// written only by saveCoachingDeptRule); a blank field keeps the default. On
// top, the Step 5a MANAGER LAYER (Notifications.gs) lets a dept's manager
// make a gate STRICTER -- flag more agents: a higher ratio, fewer points
// behind, fewer missed rings -- never looser, and only once
// NOTIFY_MANAGER_EDIT is on. The window (10 workdays) and the schedule stay
// admin-only and company-wide.
var COACHING_DEPT_RULES_PROP_ = 'COACHING_DEPT_RULES';
var COACHING_DEPT_RULES_MEMO_ = null;   // per execution (F39)
// gate -> [manager-layer field, min, max] (the ratio is held as a PERCENT)
var COACHING_GATE_FIELDS_ = Object.freeze({
  maxTeamRatioPct: ['coachRatioPct', 5, 100],
  behindPts:       ['coachBehindPts', 0, 50],
  minMissed:       ['coachMinMissed', 1, 1000],
});

// CO-1 (owner 2026-11-05): a department may use a FLAT answer-rate gate
// instead of the team-relative pair -- flag an agent who answers less than
// `flatRatePct` % of their rings (plus the missed-rings volume gate). Set =
// flat mode (the ratio and points-behind gates are not applied); blank = the
// team-relative gates. Admin-only: the manager layer's stricter values apply
// to the team-relative gates and the missed rings, never to this floor.
var COACHING_FLAT_FIELD_ = 'flatRatePct';
var COACHING_FLAT_LIMITS_ = [1, 100];

function coachingDefaultGates_() {
  return { maxTeamRatioPct: Math.round(COACHING_MAX_TEAM_RATIO_ * 100),
           behindPts: COACHING_BEHIND_TEAM_PTS_, minMissed: COACHING_MIN_MISSED_ };   // flatRatePct: present only when set (CO-1)
}

/** The stored per-dept admin gates; a malformed property reads as EMPTY. */
function readCoachingDeptRules_() {
  if (COACHING_DEPT_RULES_MEMO_) return COACHING_DEPT_RULES_MEMO_;
  var out = {};
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(COACHING_DEPT_RULES_PROP_);
    var obj = raw ? JSON.parse(raw) : {};
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      Object.keys(obj).forEach(function (dept) {
        var r = obj[dept] || {}, clean = {};
        Object.keys(COACHING_GATE_FIELDS_).concat([COACHING_FLAT_FIELD_]).forEach(function (g) {
          var v = Number(r[g]);
          if (r[g] !== '' && r[g] != null && isFinite(v)) clean[g] = v;
        });
        if (Object.keys(clean).length) out[dept] = clean;
      });
    }
  } catch (e) {
    Logger.log('readCoachingDeptRules_: unreadable -- defaults apply: %s', e);
  }
  COACHING_DEPT_RULES_MEMO_ = out;
  return out;
}

/** The admin's gates for a dept: its overrides over the company defaults. */
function coachingAdminGates_(dept) {
  var g = coachingDefaultGates_();
  var o = readCoachingDeptRules_()[dept] || {};
  Object.keys(o).forEach(function (k) { g[k] = o[k]; });
  return g;
}

/**
 * The gates the engine applies for a dept: `{ admin, manager, effective }`,
 * each `{maxTeamRatioPct, behindPts, minMissed}` (manager: only the fields a
 * manager set, and only while the layer is on). `effective` is the stricter
 * per gate (notifyStricterOf_, Notifications.gs).
 */
function coachingEffectiveGates_(dept) {
  var admin = coachingAdminGates_(dept);
  var manager = {}, effective = {};
  Object.keys(COACHING_GATE_FIELDS_).forEach(function (g) {
    var field = COACHING_GATE_FIELDS_[g][0];
    var mv = (typeof notifyAppliedManagerValue_ === 'function') ? notifyAppliedManagerValue_(dept, field) : null;
    if (mv != null) manager[g] = mv;
    effective[g] = (typeof notifyStricterOf_ === 'function') ? notifyStricterOf_(field, admin[g], mv) : admin[g];
  });
  if (admin.flatRatePct != null) effective.flatRatePct = admin.flatRatePct;   // CO-1: admin-only
  return { admin: admin, manager: manager, effective: effective };
}

/** computeCoachingFlags_'s opts from a gates object. */
function coachingFlagOpts_(g) {
  return { maxTeamRatio: g.maxTeamRatioPct / 100, behindPts: g.behindPts, minMissed: g.minMissed,
           flatRatePct: g.flatRatePct != null ? g.flatRatePct : null };
}

/** PURE. The gates as one line of text (emails, logs). */
function coachingGatesText_(g) {
  g = g || coachingDefaultGates_();
  if (g.flatRatePct != null) {
    return 'Flagged when an agent answers less than ' + g.flatRatePct + '% of their rings, with '
      + g.minMissed + '+ missed rings over ' + COACHING_WINDOW_WORKDAYS_ + ' workdays.';
  }
  return 'Flagged when an agent answers less than ' + g.maxTeamRatioPct + '% as often as the team, at least '
    + g.behindPts + ' points behind, with ' + g.minMissed + '+ missed rings over ' + COACHING_WINDOW_WORKDAYS_ + ' workdays.';
}

/**
 * Validates one department's gates from a save request: `{ dept, rec }`,
 * `rec` holding only the fields set. `req.mode === 'team'` (or a blank
 * flatRatePct) leaves the flat gate unset. Throws a readable message.
 */
function coachingCleanRule_(req) {
  req = req || {};
  var dept = String(req.department || '').trim();
  if (!dept) throw new Error('Department is required.');
  if (getAllDepartments_().indexOf(dept) === -1) throw new Error('Unknown department: ' + dept);
  var rec = {};
  Object.keys(COACHING_GATE_FIELDS_).forEach(function (g) {
    var v = req[g];
    if (v === '' || v == null) return;
    var n = Number(v), lim = COACHING_GATE_FIELDS_[g];
    if (!isFinite(n) || n < lim[1] || n > lim[2]) {
      throw new Error(dept + ': ' + g + ' must be a number from ' + lim[1] + ' to ' + lim[2] + '.');
    }
    rec[g] = g === 'minMissed' ? Math.round(n) : Math.round(n * 10) / 10;
  });
  var fv = req[COACHING_FLAT_FIELD_];
  if (req.mode === 'flat' && (fv === '' || fv == null)) throw new Error(dept + ': a flat gate needs an answer % (1 to 100).');
  if (req.mode !== 'team' && fv !== '' && fv != null) {
    var fn = Number(fv);
    if (!isFinite(fn) || fn < COACHING_FLAT_LIMITS_[0] || fn > COACHING_FLAT_LIMITS_[1]) {
      throw new Error(dept + ': the flat answer % must be a number from 1 to 100.');
    }
    rec[COACHING_FLAT_FIELD_] = Math.round(fn * 10) / 10;
  }
  return { dept: dept, rec: rec };
}

/** Writes cleaned rules (`[{dept, rec}]`) in ONE read-modify-write under the lock. */
function coachingWriteRules_(list) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Busy -- please retry in a moment.');
  try {
    var props = PropertiesService.getScriptProperties();
    var cur = {};
    try { cur = JSON.parse(props.getProperty(COACHING_DEPT_RULES_PROP_) || '{}') || {}; } catch (pe) { cur = {}; }
    if (typeof cur !== 'object' || Array.isArray(cur)) cur = {};
    list.forEach(function (x) {
      if (Object.keys(x.rec).length) cur[x.dept] = x.rec; else delete cur[x.dept];
    });
    if (Object.keys(cur).length) props.setProperty(COACHING_DEPT_RULES_PROP_, JSON.stringify(cur));
    else props.deleteProperty(COACHING_DEPT_RULES_PROP_);
    COACHING_DEPT_RULES_MEMO_ = null;
    var who = Session.getActiveUser().getEmail();
    list.forEach(function (x) {
      Logger.log('saveCoachingDeptRule: %s %s by %s', x.dept, JSON.stringify(x.rec) || '(defaults)', who);
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * RPC (admin): set a department's coaching gates. `req = { department,
 * maxTeamRatioPct, behindPts, minMissed }`; a blank field returns that gate
 * to the company default, all blank clears the dept. Config write (INV-01):
 * assertAdmin_ + validation + LockService + a Logger audit line.
 */
function saveCoachingDeptRule(req) {
  assertAdmin_();
  var x = coachingCleanRule_(req);
  coachingWriteRules_([x]);
  return { department: x.dept, gates: coachingEffectiveGates_(x.dept) };
}

/**
 * RPC (admin, CO-1): save several departments' gates at once --
 * `req = { rules: [<saveCoachingDeptRule req>, ...] }`. Every rule is
 * validated FIRST, so one bad value saves nothing; then one locked write.
 * Same INV-01 config-write mitigations as the single save.
 */
function saveCoachingDeptRules(req) {
  assertAdmin_();
  var rules = (req && req.rules) || [];
  if (!Array.isArray(rules) || !rules.length) throw new Error('Nothing to save.');
  if (rules.length > 60) throw new Error('Too many departments in one save.');
  var seen = {};
  var list = rules.map(function (r) {
    var x = coachingCleanRule_(r);
    if (seen[x.dept]) throw new Error(x.dept + ' appears twice.');
    seen[x.dept] = true;
    return x;
  });
  coachingWriteRules_(list);
  var out = {};
  list.forEach(function (x) { out[x.dept] = coachingEffectiveGates_(x.dept); });
  return { saved: list.map(function (x) { return x.dept; }), gates: out };
}

/** Every dept's gates, for the worklist page. Best-effort per dept. */
function coachingAllDeptGates_() {
  var out = {};
  (getAllDepartments_() || []).forEach(function (d) {
    if (isCustodialDept_(d)) return;   // P5: not a team to coach
    try { out[d] = coachingEffectiveGates_(d); } catch (e) { /* skip */ }
  });
  return out;
}

/**
 * PURE. The trailing N-working-day window ending at `latestIso` (stepping
 * the end back first if it lands on a weekend/holiday). `isHolidayFn` is
 * injected for testability; production passes isCompanyHoliday_.
 */
function coachingWindowFromLatest_(latestIso, workdays, isHolidayFn) {
  var n = workdays || COACHING_WINDOW_WORKDAYS_;
  var isHol = isHolidayFn || function () { return false; };
  var d = new Date(latestIso + 'T12:00:00');
  if (isNaN(d.getTime())) return null;
  var iso = function (dt) {
    var p = function (x) { return x < 10 ? '0' + x : String(x); };
    return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate());
  };
  var isBiz = function (dt) {
    var dow = dt.getDay();
    return dow !== 0 && dow !== 6 && !isHol(iso(dt));
  };
  while (!isBiz(d)) d.setDate(d.getDate() - 1);
  var to = iso(d);
  var counted = 1;
  while (counted < n) {
    d.setDate(d.getDate() - 1);
    if (isBiz(d)) counted++;
  }
  return { from: iso(d), to: to };
}

/**
 * PURE. Applies the three gates to one dept's computeSummary_ rows.
 * `excludes` = the dept's TEAM_AVG_EXCLUDES names (exact match). Returns
 * flagged agents worst-first (largest gap behind the team).
 */
function computeCoachingFlags_(rows, excludes, opts) {
  var o = opts || {};
  var maxRatio  = o.maxTeamRatio != null ? o.maxTeamRatio : COACHING_MAX_TEAM_RATIO_;
  var behindPts = o.behindPts    != null ? o.behindPts    : COACHING_BEHIND_TEAM_PTS_;
  var minMissed = o.minMissed    != null ? o.minMissed    : COACHING_MIN_MISSED_;
  var flat      = o.flatRatePct  != null && isFinite(Number(o.flatRatePct)) ? Number(o.flatRatePct) : null;   // CO-1
  var exSet = {};
  (excludes || []).forEach(function (n) { exSet[String(n)] = true; });

  // Team aggregate rate: sum over roster agents with activity, excludes out.
  var tA = 0, tM = 0;
  (rows || []).forEach(function (r) {
    if (!r || r.matchedViaRoster === false || exSet[r.agent]) return;
    tA += Number(r.totalAnswered) || 0;
    tM += Number(r.totalMissed) || 0;
  });
  var teamRate = (tA + tM) > 0 ? (tA / (tA + tM) * 100) : null;

  var flags = [];
  (rows || []).forEach(function (r) {
    if (!r || r.matchedViaRoster === false || exSet[r.agent]) return;
    var a = Number(r.totalAnswered) || 0;
    var m = Number(r.totalMissed) || 0;
    if (a + m === 0) return;
    var rate = a / (a + m) * 100;
    if (m < minMissed) return;                              // volume gate
    if (flat != null) {
      if (rate >= flat) return;                             // CO-1: the flat floor alone
    } else {
      // A team that answers nothing gives no baseline to be "half of" -- no
      // flags rather than flagging everyone against a zero.
      if (teamRate == null || teamRate <= 0) return;
      if (rate >= teamRate * maxRatio) return;              // headline ratio gate
      if ((teamRate - rate) < behindPts) return;            // absolute floor beneath it
    }
    var tr = teamRate || 0;
    flags.push({
      agent: r.agent,
      rung: Number(r.totalRung) || (a + m),
      missed: m,
      answered: a,
      ratePct: Math.round(rate * 10) / 10,
      teamRatePct: Math.round(tr * 10) / 10,
      gapPts: Math.round((tr - rate) * 10) / 10,
      // "answers N% as often as the team" -- the sentence a manager reads.
      teamRatioPct: tr > 0 ? Math.round(rate / tr * 1000) / 10 : 0,
      flatRatePct: flat,
    });
  });
  // Worst RELATIVE standing first (the gate's own metric), gap as tiebreak.
  flags.sort(function (x, y) {
    return (x.teamRatioPct - y.teamRatioPct) || (y.gapPts - x.gapPts);
  });
  return flags;
}

/**
 * Admin RPC (read-only, INV-01-clean): the current coaching flags across
 * every department, over the trailing window ending at the latest DQE date.
 * Per-dept best-effort — one dept's failure records an error entry rather
 * than killing the scan.
 */
function previewCoachingFlags() {
  assertAdmin_();
  return computeCoachingPreview_();
}

/**
 * Gate-free core shared by the admin preview RPC above and the Phase-3
 * delivery trigger (runCoachingDelivery_; its callers gate themselves. O-3: a
 * time trigger DOES run as its installing owner -- CacheWarm calls the gated
 * public functions from a trigger by design -- so this split is about not
 * coupling an engine to an RPC gate, not about a missing identity).
 * Underscore = RPC-unreachable.
 */
function computeCoachingPreview_() {
  var latest = getLatestDataDate();
  if (!latest) return { available: false, reason: 'no DQE data' };
  var win = coachingWindowFromLatest_(latest, COACHING_WINDOW_WORKDAYS_,
    // #81: a holiday or an ALL-department exception day is not a coaching workday.
    metricsOffDayFn_(null));
  if (!win) return { available: false, reason: 'bad latest date: ' + latest };
  // P5: a custodial department (leadership / administrative roles) is never
  // scanned -- nobody there is measured against a team answer rate.
  var flags = [], errors = [];
  var depts = (getAllDepartments_() || []).filter(function (d) { return !isCustodialDept_(d); });
  depts.forEach(function (dept) {
    try {
      coachingDeptFlags_(dept, win).forEach(function (f) { flags.push(f); });
    } catch (e) {
      errors.push({ dept: dept, error: String(e && e.message || e) });
    }
  });
  flags.sort(function (x, y) {
    return (x.teamRatioPct - y.teamRatioPct) || (y.gapPts - x.gapPts);
  });
  return {
    available: true,
    window: win,
    thresholds: {
      windowWorkdays: COACHING_WINDOW_WORKDAYS_,
      maxTeamRatio: COACHING_MAX_TEAM_RATIO_,
      behindTeamPts: COACHING_BEHIND_TEAM_PTS_,
      minMissed: COACHING_MIN_MISSED_,
    },
    deptsScanned: depts.length,
    flags: flags,
    errors: errors,
  };
}

/** One dept's flags over `win`, under that dept's applied gates (Step 5b). */
function coachingDeptFlags_(dept, win) {
  var summary = computeSummary_(dept, win.from, win.to, 'roster');
  var gates = coachingEffectiveGates_(dept).effective;   // per dept, stricter-only clamp
  var deptFlags = computeCoachingFlags_((summary && summary.rows) || [],
    getTeamAvgExcludes_(dept), coachingFlagOpts_(gates));
  deptFlags.forEach(function (f) { f.dept = dept; f.gates = gates; });
  return deptFlags;
}

/** The trailing coaching window ending at the latest DQE date, or null. */
function coachingCurrentWindow_() {
  var latest = getLatestDataDate();
  if (!latest) return null;
  return coachingWindowFromLatest_(latest, COACHING_WINDOW_WORKDAYS_,
    // #81: a holiday or an ALL-department exception day is not a coaching workday.
    metricsOffDayFn_(null));
}

/** Editor wrapper (the Run-picker convention: no trailing underscore) with
 *  Logger output so an editor run reads as a report, not a silent return. */
function runCoachingPreview() {
  var out = previewCoachingFlags();
  Logger.log('Coaching preview: %s', JSON.stringify(out.window || {}));
  if (!out.available) { Logger.log('Unavailable: %s', out.reason); return out; }
  Logger.log('%s dept(s) scanned, %s flag(s), %s error(s)',
    out.deptsScanned, out.flags.length, (out.errors || []).length);
  out.flags.forEach(function (f) {
    Logger.log('  %s | %s: answers %s%% as often as the team (%s%% vs %s%%, %s pts behind) — %s missed of %s rung',
      f.dept, f.agent, f.teamRatioPct, f.ratePct, f.teamRatePct, f.gapPts, f.missed, f.rung);
  });
  (out.errors || []).forEach(function (e) { Logger.log('  ERROR %s: %s', e.dept, e.error); });
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// Phase 3 — DELIVERY (Batch F-e): the separate coaching worklist + admin email
// ═══════════════════════════════════════════════════════════════════════════
//
// Owner rulings (increments 122/124, unchanged here): delivery is an email
// plus a card in a SEPARATE coaching worklist — NEVER mixed into the
// customer-account Escalations; all depts, no pilot; ADMIN-ONLY until the
// owner releases it to managers (every surface below is assertAdmin_-gated,
// so release = swapping gates, not rebuilding). Cross-dept de-dup is
// deliberately NOT done (owner investigating the Shamir Alam double-flag);
// 0%-answered agents are genuine flags.
//
// Shape: a weekly trigger (runCoachingDelivery_, gated on
// COACHING_DELIVERY_ENABLED — the flag-gated-engine pattern, and it MUST
// stay in SystemHealth's svc() list per the install-readiness rule)
// recomputes the flags, upserts them into the Neon `coaching_flags` table
// (one OPEN row per (dept, agent) via a partial unique index; a continuing
// flag refreshes its metrics instead of duplicating; a closed row does not
// block a later re-flag), and emails the admins ONLY when there are NEW
// flags — a continuing flag is not news, and MailApp quota is shared with
// alerts/digests (the B3 lesson). An open row whose agent stops flagging is
// deliberately NOT auto-closed: the coach decides when the conversation
// happened, not the math; the worklist shows lastSeen so staleness is
// visible.
//
// INV-01: updateCoachingFlagStatus is an ADMIN-gated Neon write (the
// applyOrphanRename class — assertAdmin_ + validation + LockService + a
// Logger.log audit line + closed_by/at on the row). No sheet is touched
// anywhere. INV-55 is NOT extended: nothing here is per-dept-manager
// writable until release.

var COACHING_DELIVERY_HOUR_ = 8;        // Monday morning, Central (trigger)
var COACHING_CLOSE_ACTIONS_ = ['met', 'rotated', 'dismissed'];   // Step 5b
var COACHING_NOTE_MAX_ = 500;

function coachingEnsureTable_(conn) {
  var ddl = conn.createStatement();
  ddl.execute('CREATE TABLE IF NOT EXISTS coaching_flags ('
    + 'id text PRIMARY KEY, '
    + 'department text NOT NULL, '
    + 'agent_name text NOT NULL, '
    + 'window_from date, window_to date, '
    + 'rate_pct double precision, team_rate_pct double precision, '
    + 'team_ratio_pct double precision, gap_pts double precision, '
    + 'missed int, rung int, answered int, '
    + 'times_flagged int DEFAULT 1, '
    + "status text NOT NULL DEFAULT 'open', "
    + 'created_at timestamptz DEFAULT now(), '
    + 'updated_at timestamptz DEFAULT now(), '
    + 'closed_by text, closed_at timestamptz, note text)');
  ddl.close();
  // ONE open row per (dept, agent); closed history never blocks a re-flag.
  var idx = conn.createStatement();
  idx.execute('CREATE UNIQUE INDEX IF NOT EXISTS uq_coaching_open '
    + "ON coaching_flags (department, agent_name) WHERE status = 'open'");
  idx.close();
}

/**
 * PURE (tests/unit/coaching.test.js): splits a fresh flag run against the
 * currently-OPEN rows. `newFlags` have no open row (insert + email);
 * `continuing` pair each flag with its open row id (metrics refresh, no
 * email); `recoveredOpenRows` are open rows whose agent no longer flags —
 * reported, never auto-closed (see the header note).
 */
function coachingDeliveryDiff_(flags, openRows) {
  var openByKey = {};
  (openRows || []).forEach(function (r) {
    openByKey[r.department + '||' + r.agent_name] = r;
  });
  var seen = {};
  var out = { newFlags: [], continuing: [], recoveredOpenRows: [] };
  (flags || []).forEach(function (f) {
    var key = f.dept + '||' + f.agent;
    seen[key] = true;
    var open = openByKey[key];
    if (open) out.continuing.push({ flag: f, id: open.id });
    else out.newFlags.push(f);
  });
  (openRows || []).forEach(function (r) {
    if (!seen[r.department + '||' + r.agent_name]) out.recoveredOpenRows.push(r);
  });
  return out;
}

/** Plain-text admin email for a run that produced NEW flags (the watchdog
 *  email family, not the EmailKit report family — this is a notification). */
function coachingEmailBody_(newFlags, continuingCount, recoveredCount, win, dashUrl) {
  var lines = [
    'The weekly coaching check flagged ' + newFlags.length + ' NEW agent(s) over '
      + win.from + ' .. ' + win.to + ' (10 working days).',
    '',
  ];
  newFlags.forEach(function (f) {
    lines.push('  ' + f.dept + ' | ' + f.agent + ': answers ' + f.teamRatioPct
      + '% as often as the team (' + f.ratePct + '% vs ' + f.teamRatePct
      + '%, ' + f.gapPts + ' pts behind) — ' + f.missed + ' missed of ' + f.rung + ' rung');
  });
  lines.push('');
  if (continuingCount) {
    lines.push(continuingCount + ' earlier flag(s) are still open in the worklist (metrics refreshed; not re-notified).');
  }
  if (recoveredCount) {
    lines.push(recoveredCount + ' open flag(s) no longer meet the gates this window — left open for you to close '
      + '(the math does not know whether the conversation happened).');
  }
  lines.push('', 'Worklist: ' + (dashUrl ? (dashUrl + '#/admin/coaching') : '(set DASHBOARD_URL for a link)'),
    '', 'Gates: rate < ' + (COACHING_MAX_TEAM_RATIO_ * 100) + '% of team rate, >= '
      + COACHING_BEHIND_TEAM_PTS_ + ' pts behind, >= ' + COACHING_MIN_MISSED_
      + ' missed — over roster rows only (INV-53), TEAM_AVG_EXCLUDES out of both sides.',
    'Admin-only until released (owner ruling); managers are not copied.');
  return lines.join('\n');
}

// ── The MANAGER email, held for admins (Step 5b) ──────────────────────────
//
// What a department's managers will receive once coaching is released: their
// own dept's NEW flags, worded for the person who has the conversation. Until
// release it is HELD FOR ADMINS -- coachingManagerRecipients_ is the ONE place
// that decides who gets it, and today it returns the admins, naming the
// managers it would reach. Release = changing that function, nothing else.

function coachingManagerRecipients_(dept) {
  var managers = [];
  try { if (typeof lookupDeptManagers_ === 'function') managers = lookupDeptManagers_(dept) || []; } catch (e) { managers = []; }
  return { to: getAdminEmails_(), wouldGoTo: managers, held: true };
}

/** PURE-ish: the manager email for one dept -- `{ subject, notice, body }`. */
function coachingManagerEmail_(dept, flags, win, rcpt) {
  var n = flags.length;
  var g = (flags[0] && flags[0].gates) || coachingDefaultGates_();
  var line = function (f) {
    return f.agent + ': answered ' + f.ratePct + '% of their rings while the team answered '
      + f.teamRatePct + '% (about ' + Math.round(f.teamRatioPct) + '% as often as their teammates), with '
      + f.missed + ' missed rings over ' + COACHING_WINDOW_WORKDAYS_ + ' workdays';
  };
  var heldFor = rcpt && rcpt.wouldGoTo && rcpt.wouldGoTo.length ? rcpt.wouldGoTo.join(', ') : 'no manager on file yet';
  var heldText = 'Held for admins: this is the email ' + dept + "'s managers (" + heldFor
    + ') will get once coaching is released. They were not sent it.';
  var subject = '[Held for admins] Coaching for ' + dept + ': ' + n + ' agent' + (n === 1 ? '' : 's') + ' to talk with';
  var notice = {
    tone: 'neutral', kicker: 'Coaching · ' + dept,
    title: n + ' agent' + (n === 1 ? '' : 's') + ' to talk with',
    subtitle: win.from + ' .. ' + win.to + ' (' + COACHING_WINDOW_WORKDAYS_ + ' workdays)',
    callout: { kicker: 'Held for admins', html: appEsc_(heldText), tone: 'warn' },
    table: coachingFlagTable_(flags, false, 'Answering well behind ' + (g.flatRatePct != null ? 'the ' + g.flatRatePct + '% floor' : 'the team')),
    stepsTitle: 'What to do',
    steps: [
      { head: 'Talk, or change the queues.', body: 'Meet with each of them about it, or change their queue assignment.' },
      { head: 'Close the flag.', body: 'Mark it Met (you talked), Rotated (you changed the queues) or Dismissed (not a real issue) in the coaching worklist.' },
    ],
    ctaUrl: appDashUrl_('#/admin/coaching'), ctaLabel: 'Open the coaching worklist',
    footerHtml: appEsc_(coachingGatesText_(g)),
  };
  var body = [heldText, '', subject.replace('[Held for admins] ', ''), win.from + ' .. ' + win.to, '']
    .concat(flags.map(function (f) { return '  - ' + line(f); }))
    .concat(['', 'What to do: meet with each of them, or change their queue assignment; then mark the flag Met,',
      'Rotated or Dismissed in the coaching worklist.']).join('\n');
  return { subject: subject, notice: notice, body: body };
}

/**
 * CO-2 (owner 2026-11-05): the flags as an email TABLE, one row per agent --
 * who (and, for admins, which department), their answer rate drawn against a
 * bar, the team's rate and how often they answer next to it, the missed rings.
 * Cells are escaped here (appEsc_), so the kit gets ready HTML.
 */
function coachingFlagTable_(flags, withDept, title) {
  var bad = '#b23a2c', track = '#e2e8ee', mut = '#606872';
  var bar = function (rate) {
    var r = Math.max(0, Math.min(100, Number(rate) || 0));
    var cells = (r > 0 ? '<td width="' + Math.max(1, r) + '%" style="background:' + bad + ';height:6px;font-size:0;line-height:6px;">&nbsp;</td>' : '')
      + (r < 100 ? '<td width="' + Math.max(1, 100 - r) + '%" style="background:' + track + ';height:6px;font-size:0;line-height:6px;">&nbsp;</td>' : '');
    return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin-top:4px;"><tr>' + cells + '</tr></table>';
  };
  var sub = function (t) { return '<div style="font-size:11px;color:' + mut + ';">' + t + '</div>'; };
  return {
    title: title || 'Flagged agents',
    cols: [{ label: 'Agent' }, { label: 'Answered', width: '120' }, { label: 'Team' }, { label: 'Missed', align: 'right' }],
    rows: (flags || []).map(function (f) {
      return [
        '<strong>' + appEsc_(f.agent) + '</strong>' + (withDept ? sub(appEsc_(f.dept)) : ''),
        '<strong style="color:' + bad + ';">' + appEsc_(f.ratePct) + '%</strong>' + bar(f.ratePct),
        appEsc_(f.teamRatePct) + '%' + sub(f.flatRatePct != null
          ? 'below the ' + appEsc_(f.flatRatePct) + '% floor'
          : appEsc_(Math.round(f.teamRatioPct)) + '% as often · ' + appEsc_(f.gapPts) + ' pts behind'),
        '<strong>' + appEsc_(f.missed) + '</strong>' + sub('of&nbsp;' + appEsc_(f.rung) + '&nbsp;rung'),
      ];
    }),
  };
}

/** Sends the held manager email for every dept with NEW flags. Best-effort:
 *  a failed send is counted, never thrown (the run itself already landed). */
function coachingSendHeldManagerEmails_(newFlags, win) {
  var byDept = {}, out = { sent: 0, failed: 0 };
  (newFlags || []).forEach(function (f) { (byDept[f.dept] = byDept[f.dept] || []).push(f); });
  Object.keys(byDept).forEach(function (dept) {
    try {
      var rcpt = coachingManagerRecipients_(dept);
      if (!rcpt.to || !rcpt.to.length) { out.failed++; return; }
      var m = coachingManagerEmail_(dept, byDept[dept], win, rcpt);
      sendAppEmail_({ to: rcpt.to.join(','), subject: m.subject, notice: m.notice, body: m.body });
      out.sent++;
    } catch (e) {
      out.failed++;
      Logger.log('coachingSendHeldManagerEmails_: %s failed: %s', dept, (e && e.message) || e);
    }
  });
  return out;
}

/**
 * RPC (admin): email the CALLER the manager version for one dept over the
 * current window -- what that dept's managers would read today. Throttled
 * (SEC-2). Refuses a dept with nothing flagged rather than send an empty one.
 */
function previewCoachingManagerEmail(req) {
  assertAdmin_();
  var me = String(Session.getActiveUser().getEmail() || '').trim();
  if (!me) throw new Error('Could not tell who you are -- sign in again.');
  var dept = String((req && req.department) || '').trim();
  if (getAllDepartments_().indexOf(dept) === -1) throw new Error('Unknown department: ' + dept);
  var win = coachingCurrentWindow_();
  if (!win) throw new Error('No DQE data yet.');
  var flags = coachingDeptFlags_(dept, win);
  if (!flags.length) throw new Error('No agent in ' + dept + ' meets the coaching gates for ' + win.from + ' .. ' + win.to + ' -- nothing to preview.');
  assertReportEmailThrottle_(me);
  var m = coachingManagerEmail_(dept, flags, win, coachingManagerRecipients_(dept));
  sendAppEmail_({ to: me, subject: '[Preview] ' + m.subject, notice: m.notice, body: m.body });
  return { sentTo: me, department: dept, flags: flags.length, window: win };
}

/** Trigger handler. Weekly; gated on COACHING_DELIVERY_ENABLED. */
function runCoachingDelivery_() {
  try {
    var props = PropertiesService.getScriptProperties();
    if (String(props.getProperty('COACHING_DELIVERY_ENABLED') || '') !== 'true') return;
    if (isNonWorkingDay_()) {   // WKE-1: a holiday Monday -> the next working day
      var heldTo = holdRunUntilWorkingDay_('runCoachingDeliveryHeld_', COACHING_DELIVERY_HOUR_);
      if (heldTo) {
        props.setProperty('COACHING_DELIVERY_LAST', new Date().toISOString());
        props.setProperty('COACHING_DELIVERY_LAST_RESULT', 'HELD: a weekend or company holiday -- sends on ' + heldTo);
        return;
      }
    }
    // SF-4: stamp the START -- a run killed at the 6-minute ceiling records no
    // outcome, so the Health row reads INTERRUPTED when this is newer than
    // COACHING_DELIVERY_LAST (the ENG-5 pair the digests and queue report use).
    props.setProperty('COACHING_DELIVERY_STARTED', new Date().toISOString());
    var out = coachingDeliveryRun_();
    props.setProperty('COACHING_DELIVERY_LAST', new Date().toISOString());
    props.setProperty('COACHING_DELIVERY_LAST_RESULT', out.result);
  } catch (e) {
    try {
      PropertiesService.getScriptProperties().setProperty('COACHING_DELIVERY_LAST_RESULT',
        'ERROR: ' + String(e && e.message || e).slice(0, 500));
      // SF-4: an error is an outcome -- without a timestamp the STARTED stamp
      // would read as a killed run.
      PropertiesService.getScriptProperties().setProperty('COACHING_DELIVERY_LAST', new Date().toISOString());
    } catch (pe) { /* best-effort */ }
    Logger.log('runCoachingDelivery_ failed: ' + (e && e.message ? e.message : e));
  }
}

/** WKE-1: the held run's own one-shot. */
function runCoachingDeliveryHeld_() {
  clearHeldRun_('runCoachingDeliveryHeld_');
  runCoachingDelivery_();
}

/**
 * The run itself (shared by the trigger and the admin "run now" RPC).
 * Returns { result, newCount, continuingCount, recoveredCount } where
 * `result` is the OPS-8 prefix-coded outcome string the Health page's
 * classifier reads ('ok ...' healthy / anything else trips the bad-word
 * match, as intended for ERROR/SKIPPED).
 */
function coachingDeliveryRun_() {
  var preview = computeCoachingPreview_();
  if (!preview.available) {
    return { result: 'skipped (' + preview.reason + ')', newCount: 0, continuingCount: 0, recoveredCount: 0 };
  }
  // BU-4 (broad-scan 2026-10-01): a dept whose compute THREW produced no flags,
  // so every open flag in it diffed as "recovered" -- the run reported `ok 0
  // new` and told the admins those agents had improved. An errored dept's open
  // flags are now left out of the diff (untouched: not refreshed, not
  // recovered), the run is PARTIAL, and a run where EVERY dept errored is a
  // FAILED run that writes nothing.
  var errors = preview.errors || [];
  var erroredDept = {};
  errors.forEach(function (e) { erroredDept[e.dept] = true; });
  var errNote = errors.length
    ? ' — ' + errors.length + ' dept(s) errored, their open flags left untouched: '
      + errors.map(function (e) { return e.dept; }).join(', ') + ' (first: ' + String(errors[0].error).slice(0, 160) + ')'
    : '';
  if (errors.length && errors.length >= (preview.deptsScanned || errors.length)) {
    return { result: 'FAILED (every dept errored -- nothing written, no email)' + errNote,
             newCount: 0, continuingCount: 0, recoveredCount: 0 };
  }
  var conn = getDashboardNeonConn_();
  if (!conn) {
    // Neon down: no worklist to reconcile against, and emailing flags that
    // cannot land as cards would notify without a workflow. Skip loudly.
    return { result: 'skipped (Neon unreachable — flags not persisted, no email)',
             newCount: 0, continuingCount: 0, recoveredCount: 0 };
  }
  // PCR-7: the read-diff-write below runs under the SCRIPT lock that
  // updateCoachingFlagStatus already takes. Without it an admin closing a
  // flag between the "open flags" read and the continuing UPDATE had the
  // close silently overwritten back into a refreshed open card, and two
  // overlapping runs (the trigger + "run now") both inserted the same new
  // flag -- uq_coaching_open then rolled the second batch back. Held only
  // for the database work, released before the email.
  // SF-4 (broad-scan 2026-11-24, scan F6): the schema step (CREATE TABLE +
  // CREATE UNIQUE INDEX) runs BEFORE the lock -- the ESC-D2 / F3 rule that
  // updateCoachingFlagStatus already follows. The script lock is
  // project-wide, and this run fires in the same hour as the alerts, the
  // digests and the queue report.
  try { coachingEnsureTable_(conn); }
  catch (eDdl) { try { conn.close(); } catch (ce00) {} throw eDdl; }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    try { conn.close(); } catch (ce0) {}
    return { result: 'skipped (another coaching write is in progress — try again)',
             newCount: 0, continuingCount: 0, recoveredCount: 0 };
  }
  var locked = true;
  var releaseLock = function () { if (locked) { locked = false; try { lock.releaseLock(); } catch (le) {} } };
  var txn = false;
  var pendingRaw = null;   // SF-6
  try {
    var stmt = conn.prepareStatement(
      "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
      + "SELECT id, department, agent_name FROM coaching_flags WHERE status = 'open') t");
    var rs = stmt.executeQuery();
    var json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'coaching');
    rs.close(); stmt.close();
    var openRows = JSON.parse(json || '[]').filter(function (row) { return !erroredDept[row.department]; });   // BU-4
    var diff = coachingDeliveryDiff_(preview.flags, openRows);

    conn.setAutoCommit(false); txn = true;
    diff.continuing.forEach(function (c) {
      var u = conn.prepareStatement('UPDATE coaching_flags SET '
        + 'window_from = ?::date, window_to = ?::date, rate_pct = ?, team_rate_pct = ?, '
        + 'team_ratio_pct = ?, gap_pts = ?, missed = ?, rung = ?, answered = ?, '
        // PCR-7: never rewrite a flag an admin has closed -- only an OPEN row
        // is "continuing" (defence in depth behind the lock above).
        + "times_flagged = times_flagged + 1, updated_at = now() WHERE id = ? AND status = 'open'");
      u.setString(1, preview.window.from); u.setString(2, preview.window.to);
      u.setString(3, String(c.flag.ratePct)); u.setString(4, String(c.flag.teamRatePct));
      u.setString(5, String(c.flag.teamRatioPct)); u.setString(6, String(c.flag.gapPts));
      u.setString(7, String(c.flag.missed)); u.setString(8, String(c.flag.rung));
      u.setString(9, String(c.flag.answered)); u.setString(10, c.id);
      u.execute(); u.close();
    });
    diff.newFlags.forEach(function (f) {
      var i = conn.prepareStatement('INSERT INTO coaching_flags '
        + '(id, department, agent_name, window_from, window_to, rate_pct, team_rate_pct, '
        + 'team_ratio_pct, gap_pts, missed, rung, answered) '
        + "VALUES (?, ?, ?, ?::date, ?::date, ?, ?, ?, ?, ?, ?, ?)");
      i.setString(1, Utilities.getUuid());
      i.setString(2, f.dept); i.setString(3, f.agent);
      i.setString(4, preview.window.from); i.setString(5, preview.window.to);
      i.setString(6, String(f.ratePct)); i.setString(7, String(f.teamRatePct));
      i.setString(8, String(f.teamRatioPct)); i.setString(9, String(f.gapPts));
      i.setString(10, String(f.missed)); i.setString(11, String(f.rung));
      i.setString(12, String(f.answered));
      i.execute(); i.close();
    });
    conn.commit();
    // SF-6 (broad-scan 2026-11-24, scan F35): CLAIM the previous failed send's
    // batch while the lock is still held -- read it and take it out -- so a
    // second run that was waiting on the lock (the trigger and "Run now")
    // cannot email the same carried flags again. A send that fails below
    // parks the whole batch again, as before; a run killed between this claim
    // and the send loses only the re-email (the flags stay on the worklist).
    try {
      var claimProps = PropertiesService.getScriptProperties();
      pendingRaw = claimProps.getProperty('COACHING_NOTIFY_PENDING');
      if (pendingRaw) claimProps.deleteProperty('COACHING_NOTIFY_PENDING');
    } catch (pce) { pendingRaw = null; }
    releaseLock();   // PCR-7: the email below needs no lock

    // P13 (OPS-1): the flags are COMMITTED above before any email, so a
    // failed send used to orphan the batch forever -- the next run classed
    // them 'continuing' ("not re-notified") and no path re-attempted the
    // email, exactly on the quota-exhausted mornings the first (largest)
    // armed batch is likeliest to hit. Un-notified flags now ride the
    // COACHING_NOTIFY_PENDING property and fold into the next send; the
    // property clears only on a CONFIRMED send.
    var propsSvc = PropertiesService.getScriptProperties();
    var carried = [];
    try {
      var pnRaw = pendingRaw;   // SF-6: claimed under the lock above
      var pn = pnRaw ? JSON.parse(pnRaw) : null;
      if (pn && pn.flags && pn.flags.length) {
        var seenKey = {};
        diff.newFlags.forEach(function (f) { seenKey[f.dept + '\u0000' + f.agent] = true; });
        carried = pn.flags.filter(function (f) {
          return f && f.dept && f.agent && !seenKey[f.dept + '\u0000' + f.agent];
        });
      }
    } catch (pe) { carried = []; }
    var toEmail = diff.newFlags.concat(carried);
    var emailNote = ' — no email (nothing new)';
    var notifyFailed = false;   // ENG-7
    if (toEmail.length) {
      var to = getAdminEmails_().join(',');   // admin-only until released (owner)
      var sentOk = false;
      if (to) {
        var dashUrl = '';
        try { dashUrl = propsSvc.getProperty('DASHBOARD_URL') || ''; } catch (e2) {}
        try {
          sendAppEmail_({
            to: to,
            subject: '[Dashboard] Coaching: ' + toEmail.length + ' new flag(s) — '
              + preview.window.from + '..' + preview.window.to,
            notice: {
              tone: 'neutral', kicker: 'Admin notice · Coaching',
              title: toEmail.length + ' new coaching flag' + (toEmail.length === 1 ? '' : 's'),
              subtitle: preview.window.from + ' .. ' + preview.window.to + ' (10 working days)',
              tiles: [{ label: 'New flags', value: String(toEmail.length), tone: 'warn' },
                      { label: 'Still open', value: String(diff.continuing.length), sub: 'metrics refreshed' },
                      { label: 'Recovered', value: String(diff.recoveredOpenRows.length), sub: 'left open to close', tone: diff.recoveredOpenRows.length ? 'good' : 'neutral' }],
              table: coachingFlagTable_(toEmail, true, 'Flagged agents'),
              callout: { kicker: 'Gates', html: 'company defaults: rate &lt; ' + (COACHING_MAX_TEAM_RATIO_ * 100) + '% of team rate, &ge; ' + COACHING_BEHIND_TEAM_PTS_
                + ' pts behind, &ge; ' + COACHING_MIN_MISSED_ + ' missed (a department may set its own, or a flat answer %) — roster rows only (INV-53), TEAM_AVG_EXCLUDES out of both sides. '
                + 'Admin-only until released; managers are not copied.', tone: 'neutral' },
              ctaUrl: appDashUrl_('#/admin/coaching'), ctaLabel: 'Open the worklist',
              footerHtml: 'Sent by the weekly coaching delivery (Operator State #48).',
            },
            body: coachingEmailBody_(toEmail, diff.continuing.length,
              diff.recoveredOpenRows.length, preview.window, dashUrl),
          });
          sentOk = true;
        } catch (me) {
          Logger.log('coachingDeliveryRun_: notification send FAILED (%s) -- flags kept pending for retry.',
            (me && me.message) || me);
        }
      }
      if (sentOk) {
        emailNote = ' — emailed admins'
          + (carried.length ? ' (incl. ' + carried.length + ' retried from a previous failed send)' : '');
      } else {
        // Never claim notified on an unconfirmed send: park the batch and say
        // so. RUN-6: sized to FIT the ~9 KB property limit (40 full flag
        // records did not, so the save threw, was swallowed, and the note
        // still said "kept pending"); the note reports what was really kept.
        var pend = coachingPendingPayload_(preview.window, toEmail);
        var keptPending = 0;
        try {
          propsSvc.setProperty('COACHING_NOTIFY_PENDING', pend.json);
          keptPending = pend.kept;
        } catch (se) { Logger.log('coachingDeliveryRun_: pending-notify save failed: %s', se); }
        notifyFailed = true;
        emailNote = ' — EMAIL NOT SENT (' + (to ? 'send failed' : 'no admin recipients') + '); '
          + (keptPending
              ? keptPending + ' flag(s) kept pending, re-emailed on the next run'
                + (keptPending < toEmail.length ? ' (' + (toEmail.length - keptPending) + ' more did not fit and are on the worklist only)' : '')
              : 'the ' + toEmail.length + ' flag(s) could NOT be kept pending -- they are on the worklist only');
      }
    }
    // Step 5b: each dept's MANAGER email for its NEW flags, held for admins.
    var held = coachingSendHeldManagerEmails_(diff.newFlags, preview.window);
    if (held.sent) emailNote += ' — ' + held.sent + ' manager email(s) held for admins';
    if (held.failed) emailNote += ' — ' + held.failed + ' held manager email(s) not sent';
    return {
      // ENG-7 (broad-scan 2026-09-23): a run whose notification did not go
      // out is not an "ok" -- the OPS-8 classifier trusts the prefix, so the
      // old "ok … EMAIL NOT SENT" read green on the Health page while the
      // admins were never told about the new flags. NOTIFY-FAILED carries the
      // failure word the classifier already matches.
      // RUN-2: a held MANAGER email that did not send is a failed notification
      // too -- it read `ok` with the failure only in the tail of the note.
      result: ((notifyFailed || held.failed) ? 'NOTIFY-FAILED ' : errors.length ? 'PARTIAL ' : 'ok ') + diff.newFlags.length + ' new, ' + diff.continuing.length
        + ' continuing, ' + diff.recoveredOpenRows.length + ' recovered-open ('
        + preview.window.from + '..' + preview.window.to + ')'
        + emailNote + errNote,
      newCount: diff.newFlags.length,
      continuingCount: diff.continuing.length,
      recoveredCount: diff.recoveredOpenRows.length,
    };
  } catch (e) {
    if (txn) { try { conn.rollback(); } catch (rb) {} }
    throw e;
  } finally {
    releaseLock();
    try { if (txn) conn.setAutoCommit(true); } catch (ae) {}
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * PURE (RUN-6). The COACHING_NOTIFY_PENDING value: the flags the next run
 * re-emails, each cut to the fields the email reads, and as many as fit under
 * COACHING_PENDING_MAX_CHARS_ (a Script Property value is capped near 9 KB).
 * Returns { json, kept }.
 */
var COACHING_PENDING_MAX_CHARS_ = 8000;
function coachingPendingPayload_(window, flags) {
  var slim = (flags || []).map(function (f) {
    var o = { dept: f.dept, agent: f.agent, ratePct: f.ratePct, teamRatePct: f.teamRatePct,
              teamRatioPct: f.teamRatioPct, gapPts: f.gapPts, missed: f.missed, rung: f.rung };
    if (f.flatRatePct != null) o.flatRatePct = f.flatRatePct;
    return o;
  });
  var n = slim.length, json = '';
  for (; n >= 0; n--) {
    json = JSON.stringify({ window: window, flags: slim.slice(0, n) });
    if (json.length <= COACHING_PENDING_MAX_CHARS_) break;
  }
  return { json: json, kept: Math.max(0, n) };
}

// ── Worklist RPCs (admin-only until released) ─────────────────────────────

/**
 * The coaching worklist. `req.status` = 'open' (default) | 'closed' | 'all'.
 * Uncached — small, admin-only, and a fresh view after a status change
 * matters more than a saved read.
 */
function getCoachingWorklist(req) {
  assertAdmin_();
  req = req || {};
  var status = String(req.status || 'open').toLowerCase();
  if (['open', 'closed', 'all'].indexOf(status) === -1) status = 'open';
  var props = PropertiesService.getScriptProperties();
  var meta = {
    status: status,
    lastRunAt: props.getProperty('COACHING_DELIVERY_LAST') || null,
    lastResult: props.getProperty('COACHING_DELIVERY_LAST_RESULT') || null,
    enabled: String(props.getProperty('COACHING_DELIVERY_ENABLED') || '') === 'true',
    thresholds: { windowWorkdays: COACHING_WINDOW_WORKDAYS_,
                  maxTeamRatio: COACHING_MAX_TEAM_RATIO_,
                  behindTeamPts: COACHING_BEHIND_TEAM_PTS_,
                  minMissed: COACHING_MIN_MISSED_ },
    // Step 5b: every dept's admin / manager / applied gates, best-effort.
    deptGates: {},
    managerLayerOn: (typeof notifyManagerEditEnabled_ === 'function') && notifyManagerEditEnabled_(),
  };
  try { meta.deptGates = coachingAllDeptGates_(); } catch (ge) { Logger.log('getCoachingWorklist: gates skipped: %s', ge); }
  var conn = getDashboardNeonConn_();
  if (!conn) return { available: false, rows: [], meta: meta };
  try {
    coachingEnsureTable_(conn);
    var where = status === 'open' ? "WHERE status = 'open'"
      : status === 'closed' ? "WHERE status <> 'open'" : '';
    var sql = "SELECT COALESCE(json_agg(t ORDER BY (t.status = 'open') DESC, t.team_ratio_pct ASC), '[]')::text AS j FROM ("
      + 'SELECT id, department, agent_name, window_from::text AS window_from, '
      + 'window_to::text AS window_to, rate_pct, team_rate_pct, team_ratio_pct, '
      + 'gap_pts, missed, rung, answered, times_flagged, status, '
      + 'created_at::text AS created_at, updated_at::text AS updated_at, '
      + 'closed_by, closed_at::text AS closed_at, note '
      + 'FROM coaching_flags ' + where + ' ORDER BY created_at DESC LIMIT 300) t';
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery(sql);
    var json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'coaching');
    rs.close(); stmt.close();
    return { available: true, rows: JSON.parse(json || '[]'), meta: meta };
  } catch (e) {
    Logger.log('getCoachingWorklist failed: ' + (e && e.message ? e.message : e));
    return { available: false, rows: [], meta: meta };
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * Closes one OPEN flag as 'resolved' (conversation happened / queue
 * adjusted) or 'dismissed' (judged not a real issue). Open-only: two admins
 * racing from stale views get a clear error, never a silent overwrite.
 * INV-01 data-mutation set: assertAdmin_ + validation + LockService + audit
 * (closed_by/at on the row + a Logger.log line).
 */
function updateCoachingFlagStatus(req) {
  assertAdmin_();
  req = req || {};
  var id = String(req.id || '').trim();
  if (!id) throw new Error('Missing flag id.');
  var action = String(req.action || '').toLowerCase().trim();
  // Step 5b: three closes -- MET (the conversation happened), ROTATED (the
  // agent's queue assignment was changed instead), DISMISSED (not a real
  // issue). The pre-5b `resolved` is accepted as `met` (rows already closed
  // as `resolved` keep that value and read as Met).
  if (action === 'resolved') action = 'met';
  if (COACHING_CLOSE_ACTIONS_.indexOf(action) === -1) {
    throw new Error('Action must be "met", "rotated" or "dismissed".');
  }
  var note = String(req.note || '').trim().slice(0, COACHING_NOTE_MAX_);
  var admin = (Session.getActiveUser().getEmail() || '').toLowerCase();

  // F3 (broad-scan 2026-10-14): connect + schema BEFORE the lock (the ESC-D2
  // rule; coachingDeliveryRun_ follows it too since SF-4). The script lock is
  // PROJECT-WIDE, so holding it across a Neon cold start or the CREATE TABLE
  // made every other admin write -- escalation verbs, Access Control, Dept
  // Config, Alert/Digest saves, Orphan Fix -- fail its 15 s tryLock.
  var conn = getDashboardNeonConn_();
  if (!conn) throw new Error('Coaching storage (Neon) is not configured/reachable.');
  var lock = null;
  try {
    coachingEnsureTable_(conn);
    lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) {
      lock = null;
      throw new Error('Another coaching write is in progress — retry in a moment.');
    }
    var stmt = conn.prepareStatement('UPDATE coaching_flags SET status = ?, '
      + "note = NULLIF(?, ''), closed_by = ?, closed_at = now(), updated_at = now() "
      + "WHERE id = ? AND status = 'open'");
    // Bounded, so a lock wait inside Neon cannot hold the script lock for the
    // execution ceiling (the escTimed_ pattern; the fake has no setter).
    try { if (typeof stmt.setQueryTimeout === 'function') stmt.setQueryTimeout(30); } catch (te) { /* best-effort */ }
    stmt.setString(1, action);
    stmt.setString(2, note);
    stmt.setString(3, admin);
    stmt.setString(4, id);
    var updated = stmt.executeUpdate();
    stmt.close();
    if (updated !== 1) {
      throw new Error('That flag is not open any more (someone else closed it, or the id is stale) — refresh the worklist.');
    }
    Logger.log('updateCoachingFlagStatus: %s -> %s by %s%s', id, action, admin, note ? ' (note)' : '');
    return { id: id, status: action };
  } catch (e) {
    throw new Error(e && e.message ? e.message : 'Could not update the flag.');
  } finally {
    try { conn.close(); } catch (ce) {}
    if (lock) lock.releaseLock();
  }
}

// ── Trigger management (the DqeSilenceWatch template) ─────────────────────

function getCoachingDeliveryStatus() {
  assertAdmin_();
  return logStatusReturn_(getCoachingDeliveryStatus_());
}

function getCoachingDeliveryStatus_() {
  var props = PropertiesService.getScriptProperties();
  var installed = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'runCoachingDelivery_';
  });
  return {
    installed: installed,
    enabled: String(props.getProperty('COACHING_DELIVERY_ENABLED') || '') === 'true',
    lastRunAt: props.getProperty('COACHING_DELIVERY_LAST') || null,
    lastResult: props.getProperty('COACHING_DELIVERY_LAST_RESULT') || null,
  };
}

function installCoachingDeliveryTrigger() {
  assertAdmin_();
  uninstallCoachingDeliveryTrigger_();   // idempotent re-install
  ScriptApp.newTrigger('runCoachingDelivery_')
    .timeBased().everyWeeks(1).onWeekDay(ScriptApp.WeekDay.MONDAY)
    .atHour(COACHING_DELIVERY_HOUR_).create();
  PropertiesService.getScriptProperties().setProperty('COACHING_DELIVERY_ENABLED', 'true');
  return logStatusReturn_(getCoachingDeliveryStatus_());
}

function uninstallCoachingDeliveryTrigger() {
  assertAdmin_();
  uninstallCoachingDeliveryTrigger_();
  PropertiesService.getScriptProperties().deleteProperty('COACHING_DELIVERY_ENABLED');
  return logStatusReturn_(getCoachingDeliveryStatus_());
}

function uninstallCoachingDeliveryTrigger_() {
  clearHeldRun_('runCoachingDeliveryHeld_');
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runCoachingDelivery_') ScriptApp.deleteTrigger(t);
  });
}

/** Admin "run now": the FULL run (persist + email), ignoring the enabled
 *  flag — the sendAlerts manual-fire semantics, not a dry preview (that is
 *  previewCoachingFlags). */
function runCoachingDeliveryNow() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  props.setProperty('COACHING_DELIVERY_STARTED', new Date().toISOString());   // SF-4
  var out = coachingDeliveryRun_();
  props.setProperty('COACHING_DELIVERY_LAST', new Date().toISOString());
  props.setProperty('COACHING_DELIVERY_LAST_RESULT', out.result + ' [manual]');
  return logStatusReturn_(out);
}
