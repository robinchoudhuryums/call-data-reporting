/**
 * Inbound Report -- analytical view of the per-call inbound data captured in
 * Neon's `inbound_calls` (written by cdr-import/inboundCalls.js), with
 * insurer labels via the `insurance_numbers` reference table.
 *
 * Answers: how many inbound calls (per insurer / per advertised dial-in line
 * / per entry queue / per dial-in x insurer cross-cut), answered vs abandoned
 * vs abandoned-on-hold, average wait, the daily trend, a per-insurer daily
 * drill-down, and how it all compares to the immediately-preceding
 * same-length window (INV-28, via the shared computePriorWindow_).
 *
 * Public entries (callable via google.script.run):
 *   getInboundReport({ from, to, department? })
 *     -> { meta, kpis, kpisPrior, byInsurer, byDialIn, byQueue,
 *          byDialInInsurer, daily }
 *   getInboundInsurerDaily({ from, to, insurer, department? })
 *     -> { meta, daily: [{ d, calls, abandoned }] }
 *
 * AUTHORIZATION (per-dept gate, IR/PR/CR model -- opened from admin-only):
 *   - Admins: department optional. Empty/absent = the COMPANY-WIDE view
 *     (every inbound call, incl. the "Abandoned in IVR -- unattributable"
 *     bucket). A dept name = that dept's slice.
 *   - Managers: always scoped to their own department; a different
 *     department in the request is rejected. Managers see insurer labels
 *     (published business lines, not PHI) for their dept's calls.
 *
 * DEPT ATTRIBUTION (the design contract; see the CLAUDE.md gotcha):
 *   - General rule: a call belongs to the dept whose effective queue list
 *     (queuesForDept_ -- the same Dept Config-overridable dept->queue map
 *     QCD uses, including sub-queue rollup) contains its ENTRY queue.
 *     One call = one dept; multi-queue overflow stays with the entry
 *     queue's dept.
 *   - Carve-out: an ANSWERED call the caller abandoned ON HOLD attributes
 *     by `final_dept` (the answering agent's Departments value) -- an
 *     agent owned that call, so it's their dept's miss even if it entered
 *     via another dept's queue. SOFT COUPLING: final_dept is the raw CDR
 *     "Departments" label and must match the dashboard dept header
 *     (compared case-insensitively, trimmed) for the carve-out to hit; a
 *     mismatched label leaves the call attributed to no dept (still in
 *     the company view).
 *   - IVR abandons never reached a queue -> unattributable; they appear
 *     only in the company view (surfaced via kpis.abandonedIvr).
 *
 * Reads Neon via getDashboardNeonConn_ (same NEON_* props +
 * script.external_request scope as the F1 read-back). The main report reads
 * ALL aggregates in ONE round-trip (json_build_object) -- Apps Script JDBC
 * is ~0.5s/row, so per-row iteration is not an option. Best-effort: any
 * Neon null/error returns the empty shape with meta.available=false, so the
 * modal renders a clean "unavailable" state rather than throwing.
 *
 * Caching: 6 h (REPORT_CACHE_TTL_SECONDS, R24; keys carry reportFreshnessTag_()) per (dept, from, to) under
 * INBOUND_CACHE_KEY_PREFIX; the insurer drill-down caches per (dept, from,
 * to, md5(insurer)). Unavailable payloads are intentionally NOT cached so a
 * transient Neon failure isn't pinned for the TTL.
 */

// v2: kpisPrior (auto-adjacent INV-28 window) + meta.priorFrom/priorTo;
// avg_wait on the byInsurer / byDialIn / byQueue rows; new
// byDialInInsurer cross-cut (marketing-line x insurer attribution).
// v3: per-dept gating (manager access; optional `department` scoping via
// entry-queue attribution + the answered-on-hold final_dept carve-out);
// kpis.abandonedIvr; meta gains department / unmapped / companyView.
// v4 (round 4): byInsurer + byDialInInsurer are LABELED-insurer-only (the
// '(unlabeled)' catch-all row -- every non-insurer caller -- was dropped as
// misleading) and byQueue is queue-entered-calls-only (the '(none)' row --
// direct/DID calls, >50% of volume -- was dropped; Direct has its own report).
// v5 (R5): abandon_stage gains 'direct' (kpis.abandonedDirect; old rows heal
// on re-import), byDialIn rows carry display labels (DIAL_IN_LABELS map >
// derived dominant first_agent > raw number; raw kept in `number`).
// v8 (B-4): inboundDeptPredicate_ + callJourneyDeptPredicate_ match queue
// names case-insensitively (aligning with the Missed report + queue split).
// v17: EXC-3 (#81 phase 3) -- the insurer daily drill (`:daily:`) leaves out exception days like its parent row.
const INBOUND_CACHE_KEY_PREFIX = 'inbound:v19';  // v19: CNH-1 a dial-in that may not be shown (a caller's own number on an unrepaired hand-over row, or one with no proof) folds into '(none)' on byDialIn / byDialInInsurer. v18: RH-1/RH-2 meta.retentionNotes (journey horizon; a prior window before capture) and kpisPrior null when the prior window starts before capture. v17: (see INV-30). v16: PC-9 the R49 06:00 floor for CSR-family entry queues (inboundWindowClause_). v15: S2C-6 kpis.xferUnanswered -- internal transfer attempts into the dept's queues nobody answered, QCD's > 60s rule, linked or not (a separate tile; Abandoned on hold unchanged). v14: S2C-2 counts a transfer abandon only when the CALLER's call ended by the time the transfer attempt did (an agent giving up on a consult and returning to the caller is not a caller abandon). v13: S2C-2 blind-transfer abandons count for the target too (company view gains them). v12: S2C-2 an on-hold abandon during an unanswered transfer counts for the TARGET dept (kpis.onHoldTransferIn/Out). v11: PCR-1/PCR-2 a parent's scope rolls in its children's raw aliases + final-dept labels (v10: P3 is_internal exclusion on priorDr/drOutside (v9: R24 working-day prior windows)
const INBOUND_TOP_N = 50;
// Cap the requested window so an over-wide range can't trigger an
// unbounded Neon aggregation (mirrors CallerLookup's range guard). A
// year is generous for any operational inbound review.
const INBOUND_MAX_RANGE_DAYS = 366;

/**
 * Shared request gate: resolves the caller, validates from/to, and
 * resolves the dept scope. Returns { from, to, dept, deptQueues,
 * companyView }. dept='' + companyView=true for the admin all-dept view.
 */
function inboundResolveRequest_(req) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  // A-1 (broad-scan 2026-09-17): ALLOWLIST, never a `role === 'none'`
  // denylist -- the agent role (fail-closed shape, departments:[]) is
  // neither 'none' nor 'manager', so a denylist let it fall through to the
  // admin-style dept branch below the moment the vetting gate is released.
  assertManagerOrAdmin_(user);
  // TEMPORARY admin-only re-scope: the report is being vetted (data
  // discrepancies vs QCD's abandonment numbers -- different source +
  // definitions -- are noted and parked) before release to managers.
  // The per-dept manager path below is KEPT intact so restoring manager
  // access is a one-line removal of this gate.
  if (user.role !== 'admin') {
    throw new Error('The Inbound report is admin-only while it is being vetted.');
  }

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  const rangeDays = Math.round(
    (new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 1;
  if (rangeDays > INBOUND_MAX_RANGE_DAYS) {
    throw new Error('Range is capped at ' + INBOUND_MAX_RANGE_DAYS + ' days.');
  }

  let dept = String((req && req.department) || '').trim();
  if (user.role === 'manager' && !user.allDepts) {
    // R-3: SINGLE-dept managers are pinned to their own dept; absent = their
    // dept. The all-departments manager falls through to the admin-style
    // branch (data breadth per the role model) -- latent until the vetting
    // gate above is removed, but the resolver must not throw on a null
    // user.department that day.
    // Tier C: a multi-dept manager may pass ANY assigned dept; blank -> first.
    var mine = (user.departments && user.departments.length) ? user.departments : (user.department ? [user.department] : []);
    if (dept && dept !== 'ALL') {
      if (mine.indexOf(dept) === -1) throw new Error('Not authorized for this department.');
    } else {
      dept = mine[0] || user.department;
    }
  } else if (dept === 'ALL') {
    dept = '';   // F-48: admins may pass 'ALL' for the company view, like
                 // getCallJourney / directCallResolveRequest_ already accept
  } else if (dept && getAllDepartments_().indexOf(dept) === -1) {
    throw new Error('Unknown department: ' + dept);
  }

  const companyView = !dept;
  // EXC-2 (#81): an ADMIN's "include exception days" ask, before any cache key
  // (reportFreshnessTag_ carries the include flag) or query is built.
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  // Effective queue list (Dept Config-overridable, sub-queue rollup) UNIONED
  // with the dept's raw inbound-queue aliases -- inbound_calls stores the raw
  // queue spellings (e.g. "A_Q_CSR") which differ from the QCD-canonical
  // names queuesForDept_ returns (e.g. "A_Q_CustomerSuccess"). Without the
  // union, those calls don't attribute to the dept. See inboundQueuesForDept_.
  const deptQueues = companyView ? [] : inboundQueuesForDept_(dept);
  return { from: from, to: to, dept: dept, deptQueues: deptQueues,
           companyView: companyView, user: user };
}

/**
 * The queue-name set used for INBOUND dept attribution (report + journey):
 * the dept's effective QCD-canonical queues (queuesForDept_, incl. sub-queue
 * rollup) UNIONed with its admin-curated raw inbound-queue aliases
 * (getInboundQueueAliases_, INV-54). This bridges the two queue-name spaces:
 * QCD Historical Data / DEPT_QCD_QUEUES carry canonical names, but
 * inbound_calls.entry_queue/final_queue carry the raw phone-system names.
 * Order-stable, de-duped. Consumers: the inbound surfaces AND (since the
 * R8-1 name-space fix) the Missed report's queue-only SENTINEL
 * attribution in computeMissedCallsReport_ -- DQE sentinel rows carry the
 * same RAW queue names inbound_calls does, so they need the same union.
 * No QCD reader calls this (those stay on queuesForDept_).
 */
function inboundQueuesForDept_(dept, opts) {
  if (!dept) return [];
  const out = [];
  const seen = {};
  const add = function (q) {
    const v = String(q == null ? '' : q).trim();
    if (v && !seen[v]) { seen[v] = true; out.push(v); }
  };
  // `queuesForDept_` rolls a parent's CHILD queues in by default (INV-51), which
  // is right for an inbound/QCD rollup but WRONG for the sub-queue Phase 2
  // narrowing: a parent narrowed to its own-plus-children set keeps its child's
  // calls, so the "<dept> only" tab still shows them and a combined view counts
  // the child twice. Callers that want the dept's OWN queues pass
  // {includeChildren:false}; every pre-existing caller omits opts and is
  // byte-identical.
  queuesForDept_(dept, opts).forEach(add);
  if (typeof getInboundQueueAliases_ === 'function') {
    getInboundQueueAliases_(dept).forEach(add);
    // PCR-1 (broad-scan 2026-09-23): queuesForDept_ rolls a parent's CHILD
    // canonical queues in, but the raw-name aliases were the parent's own only
    // -- so a child queue whose raw name differs from its canonical one (the
    // CSR A_Q_CSR / A_Q_CustomerSuccess shape) fell out of the parent's inbound
    // report, journey scope and missed-section sentinels, contradicting "the
    // parent covers its sub-queues". Roll the children's aliases in on the
    // same terms: same opt-out, one level (inboundChildDepts_).
    if (!(opts && opts.includeChildren === false)) {
      inboundChildDepts_(dept).forEach(function (child) { getInboundQueueAliases_(child).forEach(add); });
    }
  }
  return out;
}

/**
 * PCR-2: the answered-on-hold arm's label list for `dept` -- its own Final
 * Dept Labels UNIONed with its one-level children's, lowercased, deduped.
 * The ONE source for the SQL predicate AND its two sheet-fallback mirrors
 * (the heatmap here, the outbound callback rule in OutboundReport.gs), so the
 * three cannot drift.
 */
function inboundDeptFinalLabels_(dept) {
  const labels = [];
  const add = function (l) {
    const t = String(l == null ? '' : l).trim().toLowerCase();
    if (t && labels.indexOf(t) === -1) labels.push(t);
  };
  if (typeof getFinalDeptLabels_ !== 'function') { add(dept); return labels; }
  [dept].concat(inboundChildDepts_(dept)).forEach(function (d) { getFinalDeptLabels_(d).forEach(add); });
  return labels;
}

/** PCR-1/PCR-2: the depts whose Overview parent is `dept` (one level; [] on any read failure). */
function inboundChildDepts_(dept) {
  try {
    if (typeof getOverviewParentMap_ !== 'function') return [];
    const parentMap = getOverviewParentMap_() || {};
    return Object.keys(parentMap).filter(function (child) { return parentMap[child] === dept && child !== dept; });
  } catch (e) { return []; }
}

/** Single-quote-escape a value for inline SQL literals. */
function inboundSqlLit_(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
}

/**
 * Dept-attribution predicate (decisions C + F). Empty string for the
 * company view (no scoping). `dept` / queue names are config-curated but
 * escaped anyway.
 */
function inboundDeptPredicate_(dept, deptQueues) {
  if (!dept) return '';
  // B-4: queue-name matching is CASE-INSENSITIVE, aligning this predicate
  // with the Missed report's sentinel attribution and the Phase-2 queue
  // split (both lower-case both sides). A Dept Config alias whose case
  // differs from the stored raw name used to attribute calls in the Missed
  // report but silently NOT here -- an invisible divergence, since the
  // parity check's unattributed list only shows names that match nothing.
  const queueList = (deptQueues && deptQueues.length)
    ? deptQueues.map(function (q) { return inboundSqlLit_(String(q).trim().toLowerCase()); }).join(',')
    : 'NULL';   // no mapped queues -> entry-queue arm matches nothing
  // L10: COALESCE the nullable flag to false. A NULL abandoned_on_hold would
  // make isOnHoldAnswered NULL -> NOT isOnHoldAnswered also NULL -> BOTH arms
  // evaluate NULL (three-valued logic) and the row is silently dropped from
  // every dept-scoped inbound query. The live writer always emits TRUE/FALSE,
  // so this is latent hardening for any future backfill that leaves it NULL.
  const isOnHoldAnswered = "(c.disposition='answered' AND COALESCE(c.abandoned_on_hold, false))";
  // The answered-on-hold carve-out attributes by `final_dept`, which carries the
  // raw CDR ORG-CHART label ("Customer Success", "Inside Sales - Power
  // Mobility"), NOT a dashboard dept header. Comparing it to the dept name alone
  // meant this arm had never fired in this install -- 146 such calls in one
  // 2-week window attributed to no dept at all. `getFinalDeptLabels_` returns
  // the admin-mapped labels for the dept (Dept Config "Final Dept Labels"),
  // ALWAYS including the dept name itself, so an install whose labels happen to
  // match is byte-equivalent to the old behavior and needs no config.
  // PCR-2 (broad-scan 2026-09-23): every caller passes the CHILD-inclusive
  // queue set (inboundQueuesForDept_ default), so the on-hold arm must claim the
  // children's labels too -- a sub-queue's answered-on-hold call otherwise fell
  // out of the parent's rollup while the same call unanswered would count.
  // Mutual exclusion is unchanged: a label still belongs to exactly one dept's
  // OWN list, and the parent view is a rollup of its children by design.
  const labels = inboundDeptFinalLabels_(dept);
  const labelList = labels.length
    ? labels.map(inboundSqlLit_).join(',')
    : inboundSqlLit_(String(dept).trim().toLowerCase());
  // An on-hold-answered call whose label is in NO dept's list attributed to NO
  // DEPT AT ALL: the two arms are mutually exclusive on `isOnHoldAnswered`, so
  // the entry-queue arm was deliberately skipped for those rows and an unmapped
  // label made the call vanish from every dept's report. It now falls back to
  // the ENTRY QUEUE -- where the call would have counted had it never been
  // answered. One call still lands in exactly ONE dept: either a mapped label
  // claims it, or its entry queue does. The union (not this dept's list) is what
  // makes that true -- gating the fallback on "not MY label" would count a call
  // in its own dept AND in the entry queue's dept.
  //
  // This is also what makes an AMBIGUOUS label safe to leave unmapped, which is
  // the only correct handling for one. `Field Ops` and `Field Ops Power` carry
  // both raw labels ("Field Operations (Market Activity)" / "(Markets)")
  // interchangeably, so no label->dept entry can be right for either: mapping a
  // shared label to BOTH double-counts the call, mapping it to ONE silently
  // steals the other's. Leaving it unmapped is now correct rather than
  // data-losing, because those two depts have no crossover agents -- a call that
  // entered the Field Ops queue was answered by a Field Ops agent, so the entry
  // queue attributes it correctly without the label being consulted at all.
  const allLabels = (typeof getAllFinalDeptLabels_ === 'function')
    ? getAllFinalDeptLabels_()
    : [];
  // NULL/blank final_dept is NOT IN any list (the accessors never emit ''), so a
  // label-less on-hold call takes the fallback too.
  const unmappedLabel = allLabels.length
    ? ("lower(trim(coalesce(c.final_dept,''))) NOT IN ("
       + allLabels.map(inboundSqlLit_).join(',') + ')')
    : 'true';
  // F61 (broad-scan 2026-10-14): an EMPTY union (getAllFinalDeptLabels_'s
  // fail-open on a roster read error) makes every label "unmapped", so the
  // entry-queue arm claims every on-hold call -- while THIS dept's label arm
  // still matched its FULL list, and one call landed in two depts (its label's
  // and its entry queue's). With no union, attribute by entry queue ONLY: the
  // label arm is off for every dept alike, so each call still lands once.
  const labelArm = allLabels.length
    ? 'lower(trim(c.final_dept)) IN (' + labelList + ')'
    : 'false';
  return ' AND ((' + isOnHoldAnswered
       + ' AND ' + labelArm + ')'
       + ' OR ((NOT ' + isOnHoldAnswered + ' OR ' + unmappedLabel + ')'
       + " AND lower(trim(coalesce(c.entry_queue,''))) IN (" + queueList + ')))';
}

/**
 * Drill-through (#3): the inbound-call PATH (journey) for ONE call, keyed by
 * (date, call_id). Powers the "↳ path" affordance on ABANDONED calls in the
 * Missed Calls report + the My Department missed section (whose 🚨 timestamps
 * already carry the parent call id). Returns { available, found, call } --
 * available=false when Neon is unreachable, found=false when there's no
 * matching row (the call predates inbound capture, or isn't an inbound call,
 * or isn't attributable to this dept).
 *
 * AUTH: managers are pinned to their own dept; admins may pass a dept or omit
 * it (company view). The query is ALSO scoped by the SAME dept-attribution
 * predicate the Inbound report uses (`inboundDeptPredicate_`), so a manager
 * can only pull journeys for calls attributable to THEIR dept -- a crafted
 * call_id for another dept's call returns found=false. The journey carries no
 * caller identity (no hash/number; phone-like callee names are masked at
 * capture), so it's appropriate per-call operational detail for the dept's
 * own abandoned call. NOT cached (single-row lookup, cheap). Reuses
 * `callerLookupShapeCall_` (CallerLookup.gs) for the row shape.
 *
 * NOTE: unlike the full Inbound REPORT (temporarily admin-only while vetted),
 * this per-call path detail is intentionally manager-reachable for the
 * manager's OWN dept -- it's the drill target the user asked for from the
 * Missed Calls views, and exposes no aggregate inbound data.
 */
/**
 * Dept scope for the per-call PATH drill (looser than the Inbound report's
 * `inboundDeptPredicate_`, which keys ONLY on the ENTRY queue). A manager
 * drilling from their own Missed report is often looking at an abandoned call
 * that ENTERED via an IVR/overflow queue but abandoned IN the dept's queue --
 * so its `entry_queue` isn't a dept queue but its `final_queue` is. Match if a
 * dept queue is the ENTRY or FINAL queue, or the answering dept -- still
 * dept-scoped (a call that never touched the dept's queues won't resolve), but
 * no longer drops legitimate overflow/IVR-entry abandoned calls. Empty string
 * for the admin company view (no scoping). Queue/dept names are config-curated
 * but escaped anyway.
 */
/**
 * SQL fragment scoping `inbound_calls` to (or out of) the PST work window.
 *
 * QCD's Abandoned column only counts calls inside 6:30 AM - 3:00 PM PST; the
 * inbound capture runs around the clock. Every dept-facing inbound figure must
 * therefore be window-scoped, or it counts traffic no other dept metric in this
 * app includes. `call_start` is stored RAW PST ('HH:MM:SS', the capture does
 * NOT apply the +2h CST shift), so it compares directly against
 * INBOUND_WORK_WINDOW_PST with no conversion -- zero-padded 24h times compare
 * correctly as text.
 *
 * NULL `call_start` counts as IN-window: those are pre-extension captures with
 * no time-of-day at all, and excluding them would silently shrink every
 * historical date and read as a fixed gap rather than missing data.
 *
 * Out-of-window traffic is RESEARCH data (owner ruling) -- surfaced in its own
 * `outsideWindow` block, never folded into a dept metric.
 *
 * NB the abandon HEATMAP does not use this: it is already bounded by
 * INBOUND_HEATMAP_WINDOW_START_HOUR/END_HOUR (8 AM - 5 PM CST), which is the
 * INV-18 display convention and 30 min wider at the start on purpose. Leave it.
 */
function inboundWindowClause_(inside) {
  const c = "(c.call_start IS NULL OR (c.call_start >= " + inboundWindowStartSql_()
          + " AND c.call_start < '" + INBOUND_WORK_WINDOW_PST.end + "'))";
  return inside ? c : ('NOT ' + c);
}

/**
 * PC-9 (broad-scan 2026-10-01): the R49 per-queue floor, for inbound_calls.
 * The lowercased entry-queue names that start at INBOUND_WORK_WINDOW_PST.
 * earlyStart: the CSR family's RAW names (DASHBOARD_EARLY_WINDOW.queues) plus
 * the CANONICAL side of every Dept Config `raw=canonical` pair whose raw side
 * is one of them -- the capture rewrites entry_queue to the canonical name when
 * such a pair exists (R8-N), so matching the raw names alone would miss CSR's
 * main queue (A_Q_CSR is stored as A_Q_CustomerSuccess in this install).
 * Best-effort: a config read failure leaves the raw names (never wider).
 */
function inboundEarlyQueueSet_() {
  const set = {};
  const raw = (typeof DASHBOARD_EARLY_WINDOW !== 'undefined' && DASHBOARD_EARLY_WINDOW.queues) || [];
  raw.forEach(function (q) { set[String(q).trim().toLowerCase()] = true; });
  try {
    const cfg = (typeof getActiveDeptConfigMap_ === 'function') ? getActiveDeptConfigMap_() : {};
    Object.keys(cfg || {}).forEach(function (d) {
      ((cfg[d] && cfg[d].inboundAliases) || []).forEach(function (e) {
        const t = String(e || '').trim();
        const eq = t.indexOf('=');
        if (eq <= 0) return;
        const r = t.slice(0, eq).trim().toLowerCase();
        const c = t.slice(eq + 1).trim().toLowerCase();
        if (c && set[r]) set[c] = true;
      });
    });
  } catch (e) {
    Logger.log('inboundEarlyQueueSet_: Dept Config unavailable, raw early names only: ' + (e && e.message ? e.message : e));
  }
  return set;
}

/**
 * G5 (cycle 262): which work window a department's figures are counted in, for
 * the My Department window text -- the R49 floor is per QUEUE, so the answer comes
 * from the department's mapped queues, its one-level sub-queues included (a
 * parent's page always shows the combined table).
 *   { kind: 'standard' }                      every queue starts at the standard time
 *   { kind: 'early' }                         every queue is in the CSR family (R49)
 *   { kind: 'both', earlyQueues: [names] }    some are; the page states both starts
 * A canonical (QCD) name whose raw name differs is not itself an R49 name. A
 * `raw=canonical` pair settles it (inboundEarlyQueueSet_); without the pair, an
 * early raw alias stands for ONE otherwise unknown canonical name -- unless a
 * standard raw alias is there too, when nothing says which is which.
 * No mapped queues reads standard: what the page said before.
 */
function deptWorkWindowKind_(dept, earlySet) {
  const early = earlySet || inboundEarlyQueueSet_();
  const key = function (q) { return String(q == null ? '' : q).trim().toLowerCase(); };
  const earlyNames = [];
  let standard = 0;
  [dept].concat(inboundChildDepts_(dept)).forEach(function (d) {
    const canonical = queuesForDept_(d, { includeChildren: false });
    const own = {};
    canonical.forEach(function (q) { own[key(q)] = true; });
    let spareEarly = 0, spareStandard = 0;
    getInboundQueueAliases_(d).forEach(function (q) {
      if (own[key(q)]) return;                       // the same name on both sides: counted below
      if (early[key(q)]) { spareEarly++; earlyNames.push(q); } else spareStandard++;
    });
    const unknown = canonical.filter(function (q) { return key(q) && !early[key(q)]; });
    canonical.forEach(function (q) { if (early[key(q)]) earlyNames.push(q); });
    standard += spareStandard + ((spareStandard === 0) ? Math.max(0, unknown.length - spareEarly) : unknown.length);
  });
  if (!earlyNames.length) return { kind: 'standard' };
  if (!standard) return { kind: 'early' };
  const seen = {};
  return { kind: 'both', earlyQueues: earlyNames.filter(function (q) {
    const k = key(q); if (seen[k]) return false; seen[k] = true; return true;
  }) };
}

/**
 * G5: what the client's work-window text reads (window.__WORK_WINDOW__): the
 * standard strings, the early ones, and `byDept` -- one deptWorkWindowKind_ per
 * department THIS viewer can open that is not plain standard. Best-effort: any
 * failure leaves byDept empty and the text reads the standard window.
 */
function workWindowPayload_(user) {
  const out = { pst: DASHBOARD_WORK_WINDOW.pst, cst: DASHBOARD_WORK_WINDOW.cst,
                earlyPst: DASHBOARD_EARLY_WINDOW.pst, earlyCst: DASHBOARD_EARLY_WINDOW.cst, byDept: {} };
  try {
    const depts = (user && user.departments && user.departments.length) ? user.departments
      : ((user && user.department) ? [user.department] : []);
    if (!depts.length) return out;
    const early = inboundEarlyQueueSet_();
    const byDept = {};
    depts.forEach(function (d) {
      const k = deptWorkWindowKind_(d, early);
      if (k.kind !== 'standard') byDept[d] = k;
    });
    out.byDept = byDept;
  } catch (e) {
    Logger.log('workWindowPayload_: the standard window is shown for every department: ' + (e && e.message ? e.message : e));
  }
  return out;
}

/** PC-9: the window START as a SQL expression -- 06:00 for an early-family entry queue, else 06:30. */
function inboundWindowStartSql_() {
  const early = Object.keys(inboundEarlyQueueSet_());
  if (!early.length || !INBOUND_WORK_WINDOW_PST.earlyStart) return "'" + INBOUND_WORK_WINDOW_PST.start + "'";
  return "(CASE WHEN lower(trim(coalesce(c.entry_queue, ''))) IN ("
    + early.map(inboundSqlLit_).join(',') + ") THEN '" + INBOUND_WORK_WINDOW_PST.earlyStart
    + "' ELSE '" + INBOUND_WORK_WINDOW_PST.start + "' END)";
}

/** PC-9: the JS twin for the sheet fallbacks -- the start for one entry queue. */
function inboundWindowStartFor_(entryQueue, earlySet) {
  const set = earlySet || inboundEarlyQueueSet_();
  return (INBOUND_WORK_WINDOW_PST.earlyStart && set[String(entryQueue || '').trim().toLowerCase()])
    ? INBOUND_WORK_WINDOW_PST.earlyStart : INBOUND_WORK_WINDOW_PST.start;
}

function callJourneyDeptPredicate_(dept, deptQueues) {
  if (!dept) return '';
  // B-4: case-insensitive, matching inboundDeptPredicate_ above.
  const queueList = (deptQueues && deptQueues.length)
    ? deptQueues.map(function (q) { return inboundSqlLit_(String(q).trim().toLowerCase()); }).join(',') : 'NULL';
  // PCR-2 follow-on: final_dept holds the raw CDR ORG-CHART label, so the
  // dept NAME alone matched nothing in this install -- the same gap
  // inboundDeptPredicate_ closed with the Final Dept Labels. Own + children's
  // labels (inboundDeptFinalLabels_, always incl. the dept name), matching the
  // child-inclusive queue set every caller passes. Defence-in-depth only:
  // the F-4 gate behind it still admits a call this arm misses.
  const labels = inboundDeptFinalLabels_(dept);
  const labelList = labels.length
    ? labels.map(inboundSqlLit_).join(',')
    : inboundSqlLit_(String(dept).trim().toLowerCase());
  return " AND (lower(trim(coalesce(c.entry_queue,''))) IN (" + queueList + ')'
       + " OR lower(trim(coalesce(c.final_queue,''))) IN (" + queueList + ')'
       + " OR lower(trim(coalesce(c.final_dept, ''))) IN (" + labelList + '))';
}

/**
 * Step 4 (OWNER RULING 2026-08-24): the OUTBOUND call an internal assist
 * request was placed from -- e.g. a Field Ops rep with a patient on the line
 * dials A_Q_Spanish for translation, nobody answers, and the Spanish manager
 * drills the abandon and follows it back to the call the request came from.
 *
 * THIS IS THE FIRST SURFACE WHERE ONE DEPT SEES ANOTHER DEPT'S CUSTOMER CALL,
 * so the authorization is deliberate rather than incidental:
 *
 *   THE LINK IS THE CAPABILITY, AND THE SERVER RE-DERIVES IT.
 *   A manager may drill outbound call O only if some inbound_calls row R
 *   (a) points at O via related_call_id with related_call_kind='outbound',
 *   and (b) is itself a call THAT MANAGER COULD ALREADY DRILL -- proven by
 *   the same F-4 gate the normal path uses (callIdInDeptMissedReport_: the
 *   id appears as an abandoned parent in that dept's own Missed report).
 *   The client's claim that "this is my linked call" is never trusted; the
 *   link is looked up server-side, on the manager's own dept.
 *
 * So the reachable set is exactly "outbound calls that a queue in my dept was
 * asked to help with" -- never an arbitrary outbound call, never another
 * dept's outbound activity at large. CNH-7 adds one more linking record of the
 * same kind: a call a colleague PLACED and handed to someone in my dept links
 * to ITSELF as an outbound call (Util.gs::isPlacedHandOverRow_), so the dept
 * that can already drill its inbound record can open the outbound record of
 * that same call -- the same legs, nothing wider. Admins are entitled to everything and
 * skip the derivation. Fails CLOSED on any error.
 *
 * What comes back carries NO caller identity: `callee_hash` and the write
 * timestamp are dropped by callerLookupShapeOutbound_, and the journey's
 * phone-shaped callee names were masked at capture.
 */
function getOutboundCallJourney_(callId, date, dept, user) {
  const conn = getDashboardNeonConn_();
  if (!conn) return outboundCallJourneySheetFallback_(callId, date, dept, user);
  try {
    if (user.role !== 'admin') {
      // Re-derive the capability. Managers only: admins are entitled to all
      // depts, so an ungated read for them changes nothing.
      const linkBase = 'SELECT c.call_id AS linker FROM inbound_calls c '
        + 'WHERE c.related_call_id = ? AND c.call_date = ?::date '
        + "AND lower(coalesce(c.related_call_kind, 'inbound')) = 'outbound' "
        + 'AND COALESCE(c.is_internal, FALSE) = TRUE';
      const runLink = function (pred) {
        const st = conn.prepareStatement(linkBase + pred);
        st.setString(1, callId);
        st.setString(2, date);
        const rs2 = st.executeQuery();
        const out = [];
        while (rs2.next()) out.push(String(rs2.getString('linker') || ''));
        rs2.close(); st.close();
        if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(out.join(',').length, 'journey-outbound');
        return out;
      };

      // The linking record must be one this manager COULD ALREADY DRILL, and
      // "could drill" has TWO arms in getCallJourney -- the dept-scoped
      // predicate, then the F-4 missed-report fallback. Checking only the
      // fallback (as this did originally) FALSELY REFUSED a manager who
      // reached the assist record through the predicate arm and whose id is
      // not an abandoned parent in their Missed report (e.g. a sub-60s
      // abandon, which DQE emits no sentinel for). Mirror both arms, in the
      // same order, so the outbound drill is reachable exactly when the
      // record that links to it is.
      const deptQueues2 = dept ? inboundQueuesForDept_(dept) : [];
      let entitled = runLink(callJourneyDeptPredicate_(dept, deptQueues2)).length > 0;
      if (!entitled) {
        const linkers = runLink('');
        for (let i = 0; i < linkers.length && !entitled; i++) {
          if (!linkers[i]) continue;
          if (callIdInDeptMissedReport_(dept, date, linkers[i])) entitled = true;
        }
      }
      // B1/PC-3: the THIRD arm -- the CE-2 called-back list's "↳ callback
      // path". An ordinary callback dial has no assist link, so the two arms
      // above refused every manager. Entitled iff the dial went to a caller
      // (callee_hash = caller_hash) who ABANDONED one of this dept's queues
      // within the callback window before it -- the episode population
      // (outboundAbandonWhere_'s clauses), re-derived here, never trusted from
      // the client. Only once the outbound views are RELEASED (6c): while
      // OUTBOUND_VETTING_GATE_ stands, callback data is admin-only everywhere.
      // Neon-only on purpose: the called-back list itself is Neon-only, so the
      // sheet fallback keeps refusing (fail closed).
      // RP-1 (#99): not while the admin has outbound reporting paused.
      if (!entitled && typeof OUTBOUND_VETTING_GATE_ !== 'undefined' && !OUTBOUND_VETTING_GATE_
          && !(typeof reportPausedFor_ === 'function' && reportPausedFor_('outbound', user))) {
        entitled = outboundJourneyCallbackEntitled_(conn, callId, date, dept, deptQueues2);
      }
      if (!entitled) {
        Logger.log('getOutboundCallJourney_: refused (no drillable link) call_id=%s date=%s dept=%s',
          callId, date, dept || '(none)');
        return { available: true, found: false, reason: 'not-entitled' };
      }
    }

    const sql = 'SELECT to_jsonb(o)::text AS j FROM outbound_calls o '
              + 'WHERE o.call_date = ?::date AND o.call_id = ? LIMIT 1';
    const stmt = conn.prepareStatement(sql);
    stmt.setString(1, date);
    stmt.setString(2, callId);
    const rs = stmt.executeQuery();
    const json = rs.next() ? rs.getString('j') : '';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'journey-outbound');
    rs.close(); stmt.close();
    if (!json) return { available: true, found: false, reason: 'not-captured' };
    const ocall = callerLookupShapeOutbound_(JSON.parse(json));
    return Object.assign({ available: true, found: true, kind: 'outbound', call: ocall },
                         journeyPrunedMeta_(ocall, date));   // OD-5
  } catch (e) {
    Logger.log('getOutboundCallJourney_ failed: ' + (e && e.message ? e.message : e));
    return journeyFallbackWhy_(outboundCallJourneySheetFallback_(callId, date, dept, user), e);
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * B1/PC-3. The callback arm of the outbound-journey entitlement: true iff
 * outbound call (`date`, `callId`) dialed a caller who abandoned one of
 * `dept`'s queues (child-inclusive `deptQueues`; '' = the company view, any
 * queue) in the work window, on a trackable, external, queue-reached call,
 * within OUTBOUND_CALLBACK_WINDOW_DAYS before the dial's date -- the
 * population a CE-1 episode is built from. Bound parameters for the client
 * values; fails CLOSED (false) on any error.
 *
 * F32 (broad-scan 2026-10-14): the abandon must come BEFORE the dial, to the
 * second (the engine's rule: a dial stamped the same second as the abandon
 * counts as after it). The date-only range also admitted an abandon later on
 * the dial's own day -- a dial that cannot have been a callback of it. Same
 * timestamp form as the uncalled-list SQL in OutboundReport.gs.
 */
function outboundJourneyCallbackEntitled_(conn, callId, date, dept, deptQueues) {
  try {
    const win = (typeof OUTBOUND_CALLBACK_WINDOW_DAYS !== 'undefined') ? OUTBOUND_CALLBACK_WINDOW_DAYS : 3;
    const sql = 'SELECT 1 AS ok FROM outbound_calls o '
      + 'WHERE o.call_date = ?::date AND o.call_id = ? AND o.callee_hash IS NOT NULL '
      + 'AND EXISTS (SELECT 1 FROM inbound_calls c WHERE c.caller_hash = o.callee_hash '
      +   "AND c.disposition = 'abandoned' AND COALESCE(c.is_internal, FALSE) = FALSE "
      +   "AND COALESCE(trim(c.entry_queue),'') <> '' "
      +   'AND c.call_date BETWEEN (?::date - ' + Number(win) + ') AND ?::date '
      +   "AND (c.call_date::timestamp + COALESCE(c.call_start,'00:00:00')::interval) "
      +   "<= (o.call_date::timestamp + COALESCE(o.call_start,'00:00:00')::interval) "
      +   'AND ' + inboundWindowClause_(true)
      +   inboundDeptPredicate_(dept, deptQueues) + ') LIMIT 1';
    const st = conn.prepareStatement(sql);
    st.setString(1, date);
    st.setString(2, callId);
    st.setString(3, date);
    st.setString(4, date);
    const rs = st.executeQuery();
    const ok = rs.next();
    rs.close(); st.close();
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(ok ? 1 : 0, 'journey-outbound');
    return ok;
  } catch (e) {
    Logger.log('outboundJourneyCallbackEntitled_ failed (refusing): ' + (e && e.message ? e.message : e));
    return false;
  }
}

/**
 * OD-5 (broad-scan 2026-09-17). PURE. A found call whose `journey` is NULL is
 * shaped exactly like a pre-capture row, so the drill told the operator
 * "capture predates the feature" for a 91+-day call whose journey the weekly
 * retention prune had REMOVED (NeonRetention.gs journeyDays, default 90). When
 * the call's age exceeds the journey horizon the response carries
 * `journeyPruned: true` + `journeyHorizonDays` so the client can say so
 * (AgentDay's `journey-pruned` reason, applied to the drill). Empty object
 * otherwise. `nowMs` is injectable for tests.
 */
function journeyPrunedMeta_(call, dateIso, nowMs) {
  try {
    if (!call || (call.journey && call.journey.length)) return {};
    var horizon = 90;
    if (typeof neonRetentionSettings_ === 'function') {
      horizon = Number(neonRetentionSettings_(PropertiesService.getScriptProperties()).journeyDays) || 90;
    }
    var p = String(dateIso || '').split('-');
    if (p.length !== 3) return {};
    var dayMs = Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    var ageDays = Math.floor(((nowMs != null ? nowMs : Date.now()) - dayMs) / 86400000);
    if (!(ageDays > horizon)) return {};
    return { journeyPruned: true, journeyHorizonDays: horizon, ageDays: ageDays };
  } catch (e) { return {}; }
}

function getCallJourneyImpl_(req) {
  req = req || {};
  const user = resolveUser_(Session.getActiveUser().getEmail());
  // Phase A (agent role): allowlist -- the dept pinning below only fires for
  // single-dept MANAGERS, so an unrecognized role would pass unpinned.
  assertManagerOrAdmin_(user);
  const callId = String(req.callId || '').trim();
  const date = String(req.date || '').trim();
  if (!callId) throw new Error('Missing call id.');
  if (!isIsoDate_(date)) throw new Error('date must be YYYY-MM-DD.');
  // Step 4 (owner ruling 2026-08-24): kind='outbound' drills the OUTBOUND call
  // an internal assist request was placed from -- a different table, and the
  // first surface where one dept can see another dept's customer call. See
  // getOutboundCallJourney_ for the capability check that makes it safe.
  const kind = String(req.kind || 'inbound').trim().toLowerCase();
  if (kind !== 'inbound' && kind !== 'outbound') throw new Error('Unknown journey kind.');

  let dept = String(req.department || '').trim();
  // R-3: only SINGLE-dept managers are pinned. The all-departments manager
  // (Access Control dept = ALL sentinel; user.allDepts, department:null) has
  // admin-equivalent DATA BREADTH per the role model -- the old bare
  // role==='manager' check compared dept against a null user.department and
  // threw on every journey drill for that role.
  if (user.role === 'manager' && !user.allDepts) {
    // Tier C: a multi-dept manager may pass ANY assigned dept; blank -> first.
    var mine = (user.departments && user.departments.length) ? user.departments : (user.department ? [user.department] : []);
    if (dept && dept !== 'ALL') {
      if (mine.indexOf(dept) === -1) throw new Error('Not authorized for this department.');
    } else {
      dept = mine[0] || user.department;
    }
  } else if (dept && dept !== 'ALL' && getAllDepartments_().indexOf(dept) === -1) {
    throw new Error('Unknown department: ' + dept);
  }
  if (dept === 'ALL') dept = '';   // admin / allDepts company view -> no dept scoping

  // Union the QCD-canonical queues with the dept's raw inbound aliases so a
  // call whose entry/final queue is a raw name (e.g. A_Q_CSR) still scopes to
  // the dept (same bridge as the report; the exact-id fallback below also
  // covers any still-unmapped alias).
  if (kind === 'outbound') return getOutboundCallJourney_(callId, date, dept, user);

  const deptQueues = dept ? inboundQueuesForDept_(dept) : [];
  const predicate = callJourneyDeptPredicate_(dept, deptQueues);   // '' for company view

  const conn = getDashboardNeonConn_();
  // Neon unreachable -> the sheet-fallback copy (inbound arm only; see the
  // fallback's block comment). Both auth arms are re-derived inside it.
  if (!conn) return inboundCallJourneySheetFallback_(callId, date, dept, user);
  try {
    // Run the lookup with an optional dept predicate. For MANAGERS the real
    // entitlement boundary is the F-4 server gate below
    // (callIdInDeptMissedReport_ on the exact-id fallback) -- the client-side
    // "the badge only appears in your own Missed report" property is NOT a
    // boundary (any call_id can be sent via RPC); this predicate is
    // defense-in-depth on top of the gate.
    const lookup = function (pred) {
      const sql = "SELECT to_jsonb(c)::text AS j FROM inbound_calls c "
                + "WHERE c.call_date = ?::date AND c.call_id = ?" + pred + " LIMIT 1";
      const stmt = conn.prepareStatement(sql);
      stmt.setString(1, date);
      stmt.setString(2, callId);
      const rs = stmt.executeQuery();
      const j = rs.next() ? rs.getString('j') : '';
      // F5: meter the bytes this read actually pulled (NeonRead.gs;
      // typeof-guarded like every other cross-file call here). P30: labeled
      // -- unlabeled reads fold into 'other' and defeat the ranking.
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'callJourney');
      rs.close(); stmt.close();
      return j;
    };

    let json = lookup(predicate);
    // FALLBACK: the dept predicate matches on inbound_calls' RAW queue-name
    // space (entry_queue/final_queue = the Raw Data callee queue, e.g.
    // 'A_Q_CSR'), but queuesForDept_ returns the QCD-canonical names (e.g.
    // 'A_Q_CustomerSuccess') -- a different space for several depts, so the
    // scoped query yields false negatives (the original "no path on record"
    // bug). When scoped finds nothing, retry by exact (call_date, call_id)
    // only. Admin company view runs unscoped already (predicate === ''), so
    // this only adds a fallback for the dept-scoped path.
    //
    // F-4 entitlement gate: the old fallback trusted the client's claim that
    // the call_id "is already dept-entitled upstream" -- but the RPC accepts
    // arbitrary {callId, date}, so a manager could fetch ANY dept's journey
    // by id. Now the server verifies the claim itself for managers: the id
    // must appear as an abandoned parent id in the manager's OWN dept's
    // Missed Calls report for that date (the exact surface the "↳ path"
    // badge lives on). Admins are entitled to every dept, so their fallback
    // is ungated. The journey still carries no caller identity.
    let viaFallback = false;
    let ranUnscoped = !predicate;   // admin/allDepts company view already ran unscoped
    if (!json && predicate) {
      // R-3: allDepts managers are entitled to every dept's data (breadth
      // gate, like assertDeptAccess_), so their fallback is ungated too.
      const entitled = (user.role === 'admin') || !!user.allDepts
        || callIdInDeptMissedReport_(dept, date, callId)
        || inboundLinkEntitled_(conn, callId, date, dept, deptQueues);   // PC-5
      if (entitled) { json = lookup(''); viaFallback = !!json; ranUnscoped = true; }
    }
    if (!json) {
      // R7 (M-2): classify WHY there's no record so the client can say
      // something actionable instead of the generic three-possibilities
      // message. Computed only when the unscoped lookup actually ran (so a
      // gate-closed manager learns nothing about other depts' data): probe
      // the capture floor + whether the DATE has any rows at all.
      //   'before-capture' - date predates the oldest inbound_calls row
      //   'date-gap'       - capture spans the date but has ZERO rows for it
      //                      (missed import / mirror gap -- see Neon coverage)
      //   'not-captured'   - the date has rows; THIS call just isn't one of
      //                      them (internal / direct / not inbound)
      const miss = { available: true, found: false };
      if (ranUnscoped) {
        try {
          const ps = conn.prepareStatement(
            'SELECT MIN(call_date)::text AS min_d, '
            + 'EXISTS(SELECT 1 FROM inbound_calls WHERE call_date = ?::date) AS day_has '
            + 'FROM inbound_calls');
          ps.setString(1, date);
          const prs = ps.executeQuery();
          if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(16, 'callJourney');   // OD-3: a two-column probe row
          if (prs.next()) {
            const minD = prs.getString('min_d');
            let dayHas = false;
            try { dayHas = !!prs.getBoolean('day_has'); }
            catch (be) {
              const s = String(prs.getString('day_has') || '').toLowerCase();
              dayHas = (s === 't' || s === 'true');
            }
            if (!minD) {
              miss.reason = 'before-capture';   // capture store is empty entirely
            } else if (date < String(minD).trim()) {
              miss.reason = 'before-capture'; miss.minDate = String(minD).trim();
            } else if (!dayHas) {
              miss.reason = 'date-gap';
            } else {
              miss.reason = 'not-captured';
            }
          }
          prs.close(); ps.close();
        } catch (pe) {
          Logger.log('getCallJourney reason probe failed (generic miss returned): '
            + (pe && pe.message ? pe.message : pe));
        }
      }
      return miss;
    }
    if (viaFallback) {
      Logger.log('getCallJourney: dept-scoped lookup missed (queue-name space), '
        + 'resolved via exact-id fallback. call_id=%s date=%s dept=%s', callId, date, dept || '(all)');
    }
    const icall = callerLookupShapeCall_(JSON.parse(json));
    return Object.assign({ available: true, found: true, call: icall },
                         journeyPrunedMeta_(icall, date));   // OD-5
  } catch (e) {
    // A mid-query failure (connection died, table missing) degrades the same
    // way as no-conn: try the sheet copy before reporting unavailable.
    Logger.log('getCallJourney failed (trying sheet fallback): '
      + (e && e.message ? e.message : e));
    return journeyFallbackWhy_(inboundCallJourneySheetFallback_(callId, date, dept, user), e);
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * The call path drill (inbound or outbound; every gate is in
 * getCallJourneyImpl_). EXC-2 (#81 phase 2): a call found on an exception day
 * carries `exceptionDay` { date, reason } -- the drill shows every call (it is
 * a record of what happened), and says when the reports leave that day out.
 */
function getCallJourney(req) {
  const res = getCallJourneyImpl_(req);
  try {
    if (res && res.found && typeof exceptionDayMark_ === 'function') {
      const iso = String((res.call && (res.call.callDate || res.call.call_date)) || (req && req.date) || '').slice(0, 10);
      const m = exceptionDayMark_(iso);
      if (m) res.exceptionDay = m;
    }
  } catch (e) { /* the mark is best-effort; the path itself stands */ }
  return res;
}

/**
 * PC-5 (broad-scan 2026-10-01): the THIRD inbound auth arm -- the link is the
 * capability, exactly as getOutboundCallJourney_ already rules for the
 * outbound kind (Step 4). An internal transfer record (is_internal, written
 * by inboundCalls.js) carries related_call_id = the CUSTOMER call and kind
 * 'inbound', and the client renders "view that call's path" on it. The
 * receiving dept's manager can drill that record, but the customer call itself
 * sits in the ORIGIN dept's queues and is not in the receiving dept's Missed
 * report, so both arms refused and the link was a reason-less dead end. TRUE
 * iff some internal record linking this call is one this manager could already
 * drill -- through the dept predicate (arm 1) or their Missed report (arm 2),
 * the same two arms in the same order. Best-effort: an error is false (closed).
 */
function inboundLinkEntitled_(conn, callId, date, dept, deptQueues) {
  if (!dept || !conn) return false;
  try {
    const base = 'SELECT c.call_id AS linker FROM inbound_calls c '
      + 'WHERE c.related_call_id = ? AND c.call_date = ?::date '
      + "AND lower(coalesce(c.related_call_kind, 'inbound')) = 'inbound' "
      + 'AND COALESCE(c.is_internal, FALSE) = TRUE';
    const run = function (pred) {
      const st = conn.prepareStatement(base + pred);
      st.setString(1, callId);
      st.setString(2, date);
      const rs = st.executeQuery();
      const out = [];
      while (rs.next()) out.push(String(rs.getString('linker') || ''));
      rs.close(); st.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(out.join(',').length, 'callJourney');
      return out;
    };
    if (run(callJourneyDeptPredicate_(dept, deptQueues)).length) return true;
    const linkers = run('');
    for (let i = 0; i < linkers.length; i++) {
      if (linkers[i] && callIdInDeptMissedReport_(dept, date, linkers[i])) return true;
    }
    return false;
  } catch (e) {
    Logger.log('inboundLinkEntitled_ failed (stays closed): ' + (e && e.message ? e.message : e));
    return false;
  }
}

/**
 * F-4 entitlement gate for getCallJourney's exact-id fallback: TRUE iff
 * `callId` appears as an abandoned parent id in the dept's OWN Missed
 * Calls report for `date` -- agent timelines (agents[].missedTimes) or
 * the queue-only abandoned section (queueOnly[].entries). This is the
 * same computation the "↳ path" badge is rendered from, so whatever id
 * the manager can legitimately see is exactly what passes. Runs only on
 * the manager fallback path (scoped query missed), and the report is
 * cached (missed:vN, single-day key), so repeat drills are cheap.
 * Best-effort: any error returns false (the fallback stays closed).
 */
function callIdInDeptMissedReport_(dept, date, callId) {
  if (!dept || !callId) return false;
  try {
    const rpt = getMissedCallsReport({ department: dept, from: date, to: date });
    const listHasId = function (groups, entriesKey) {
      for (let i = 0; i < ((groups && groups.length) || 0); i++) {
        const entries = groups[i][entriesKey] || [];
        for (let j = 0; j < entries.length; j++) {
          if (entries[j] && entries[j].parentId != null
              && String(entries[j].parentId) === callId) return true;
        }
      }
      return false;
    };
    return listHasId(rpt && rpt.agents, 'missedTimes')
        || listHasId(rpt && rpt.queueOnly, 'entries');
  } catch (e) {
    Logger.log('callIdInDeptMissedReport_ failed (fallback stays closed): '
      + (e && e.message ? e.message : e));
    return false;
  }
}

// ── Call-path drill: SHEET FALLBACK (Neon-outage degradation) ───────────────
// When getCallJourney cannot reach Neon, the INBOUND arm degrades to the
// 'Inbound Calls' export tab (cdr-report/inboundCallsExport.js cols 18-22 --
// Journey / Origin Agent / Origin Dept / Related Call Id / Related Call Kind
// -- exist for this reader; read BY POSITION like the heatmap's 16-17).
// Contracts that must hold here exactly as on the Neon path:
//   * BOTH auth arms, in the same order: the dept-scoped match mirrors
//     callJourneyDeptPredicate_ (entry/final queue in the dept's inbound
//     union, OR final_dept in inboundDeptFinalLabels_), then the exact-id arm gated
//     for managers by callIdInDeptMissedReport_ -- which reads the DQE
//     sheet via getMissedCallsReport's own fallback chain, so the F-4 gate
//     survives the outage. A gate-closed manager gets the same reason-less
//     miss as on the Neon path (learns nothing).
//   * The payload is shaped by the SAME callerLookupShapeCall_, so the
//     client renderers cannot tell the sources apart; a blank Journey cell
//     (a row exported when already past INBOUND_EXPORT_JOURNEY_DAYS) shapes to journey:null and renders
//     the entry->final summary, exactly like a pre-extension Neon row.
//   * Discloses itself (fallbackSource / fallbackThrough) and is NEVER
//     cached (getCallJourney is uncached by design, so this holds trivially).
//   * kind:'outbound' now has a fallback TOO (it previously had none, since
//     outbound_calls had no sheet primary): cdr-report/outboundCallsExport.js
//     mirrors the table into an "Outbound Calls" tab, and
//     outboundCallJourneySheetFallback_ below re-derives the SAME two-arm
//     entitlement from the Inbound tab's related-call columns (21-22) before
//     serving the row. Same disclosure + reason vocabulary as this one.
// Pinned by tests/unit/journey-fallback.test.js.
var INBOUND_JOURNEY_FALLBACK_TAIL_ROWS_ = 4000;   // F-20 widening tail, heatmap discipline

/** SIG-8: Neon was reached and the call-path read failed -- counted, and named on a tab-copy reply. */
function journeyFallbackWhy_(res, e) {
  var why = (typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('journey', e) : null;
  if (why && res && res.fallbackSource) res.fallbackReason = why;
  return res;
}

/**
 * SHEET FALLBACK for the call-path drill's OUTBOUND arm (kind:'outbound').
 *
 * The security-critical half is the ENTITLEMENT, and it is re-derived here
 * exactly as the Neon path derives it -- never trusted from the client: a
 * manager may drill outbound call O only if some INTERNAL inbound record
 * points at O (related_call_id = O, related_call_kind = 'outbound') AND that
 * linking record is itself one they could drill, checked over the SAME two
 * arms in the SAME order (the dept predicate first, then the F-4
 * missed-report fallback -- which reads the DQE sheet through its own
 * fallback chain, so it survives the outage too). Admins are ungated, as on
 * the Neon path.
 *
 * Reads the Inbound Calls tab (cols 21-22 carry the related-call link) and
 * the Outbound Calls tab (cdr-report/outboundCallsExport.js). Shaped by the
 * same callerLookupShapeOutbound_ contract, so the client renderers cannot
 * tell the sources apart; discloses fallbackSource / fallbackThrough, and a
 * blank Journey cell (past the export's journey retention) shapes to
 * journey:null exactly like a pre-extension Neon row.
 */
function outboundCallJourneySheetFallback_(callId, date, dept, user) {
  try {
    var ss = openSpreadsheet_();
    var ibSheet = ss.getSheetByName('Inbound Calls');
    var obSheet = ss.getSheetByName('Outbound Calls');
    if (!obSheet) return { available: false, found: false };
    var obLast = obSheet.getLastRow();
    if (obLast < 2) return { available: false, found: false };
    var obCols = obSheet.getLastColumn();
    if (obCols < 12) return { available: false, found: false };   // pre-contract tab

    // ── Entitlement (managers only; admins are entitled to everything) ──
    // PC-8 (broad-scan 2026-10-01): the SAME rule as the Neon path
    // (getOutboundCallJourney_: `user.role !== 'admin'` re-derives the link).
    // This arm used to treat an all-departments manager as admin AND skipped
    // the check whenever dept was blank -- the company view -- so during a Neon
    // outage that manager could open ANY outbound call by id, data that is
    // outside what a manager may read (a manager reads their own department's
    // outbound only, #63). A blank dept
    // now mirrors the Neon path's empty predicate: entitled iff ANY internal
    // record links the call.
    var isAdmin = !!(user && user.role === 'admin');
    if (!isAdmin) {
      if (!ibSheet) return { available: false, found: false };
      var ibLast = ibSheet.getLastRow();
      var ibCols = ibSheet.getLastColumn();
      // The link columns (21-22) are required to re-derive the capability at
      // all -- without them we must REFUSE, never fall open.
      if (ibLast < 2 || ibCols < 22) {
        return { available: true, found: false, reason: 'not-entitled',
                 fallbackSource: 'sheet' };
      }
      var ibWin = INBOUND_JOURNEY_FALLBACK_TAIL_ROWS_;
      var ibStart, ibDates;
      for (;;) {
        ibStart = Math.max(2, ibLast - ibWin + 1);
        ibDates = ibSheet.getRange(ibStart, 1, ibLast - ibStart + 1, 1).getDisplayValues();
        var ibOldest = ncCellDateIso_(ibDates[0][0]);
        if (ibStart === 2 || (ibOldest && ibOldest < date)) break;
        ibWin *= 4;
      }
      var ibFirst = -1, ibLastIdx = -1;
      for (var d0 = 0; d0 < ibDates.length; d0++) {
        if (ncCellDateIso_(ibDates[d0][0]) === date) {
          if (ibFirst < 0) ibFirst = d0;
          ibLastIdx = d0;
        }
      }
      var entitled = false;
      if (ibFirst >= 0) {
        var ibGrid = ibSheet.getRange(ibStart + ibFirst, 1, ibLastIdx - ibFirst + 1, 22)
                            .getDisplayValues();
        var qSet2 = {};
        (dept ? inboundQueuesForDept_(dept) : []).forEach(function (q) {
          qSet2[String(q).trim().toLowerCase()] = true;
        });
        var linkers = [];
        for (var li = 0; li < ibGrid.length; li++) {
          var lrow = ibGrid[li];
          // The Neon linkBase: related_call_id = ? AND is_internal = TRUE AND
          // related_call_kind = 'outbound' (NULL kind reads as 'inbound').
          if (String(lrow[20] == null ? '' : lrow[20]).trim() !== callId) continue;
          if (String(lrow[21] == null ? '' : lrow[21]).trim().toLowerCase() !== 'outbound') continue;
          if (String(lrow[16] == null ? '' : lrow[16]).trim().toUpperCase() !== 'TRUE') continue;
          linkers.push(lrow);
        }
        // Arm 1: the dept predicate (entry / final queue / final dept). A blank
        // dept (company view) is the Neon path's EMPTY predicate: any linker.
        if (!dept && linkers.length) entitled = true;
        var fdSet2 = {};
        (dept ? inboundDeptFinalLabels_(dept) : []).forEach(function (l) { fdSet2[l] = true; });
        for (var a1 = 0; a1 < linkers.length && !entitled; a1++) {
          var eq2 = String(linkers[a1][10] == null ? '' : linkers[a1][10]).trim().toLowerCase();
          var fq2 = String(linkers[a1][11] == null ? '' : linkers[a1][11]).trim().toLowerCase();
          var fd2 = String(linkers[a1][12] == null ? '' : linkers[a1][12]).trim().toLowerCase();
          if (qSet2[eq2] === true || qSet2[fq2] === true
              || (!!fd2 && fdSet2[fd2] === true)) entitled = true;
        }
        // Arm 2: the F-4 missed-report fallback, same order as the Neon path.
        for (var a2 = 0; a2 < linkers.length && !entitled; a2++) {
          var linkId = String(linkers[a2][1] == null ? '' : linkers[a2][1]).trim();
          if (!linkId) continue;
          if (dept && typeof callIdInDeptMissedReport_ === 'function'
              && callIdInDeptMissedReport_(dept, date, linkId)) entitled = true;
        }
      }
      if (!entitled) {
        Logger.log('outboundCallJourneySheetFallback_: refused (no drillable link) '
          + 'call_id=%s date=%s dept=%s', callId, date, dept);
        return { available: true, found: false, reason: 'not-entitled',
                 fallbackSource: 'sheet' };
      }
    }

    // ── The row itself (bounded widening tail scan, the F9 class) ──
    var win = INBOUND_JOURNEY_FALLBACK_TAIL_ROWS_;
    var startRow, dates;
    for (;;) {
      startRow = Math.max(2, obLast - win + 1);
      dates = obSheet.getRange(startRow, 1, obLast - startRow + 1, 1).getDisplayValues();
      var oldest = ncCellDateIso_(dates[0][0]);
      if (startRow === 2 || (oldest && oldest < date)) break;
      win *= 4;
    }
    var first = -1, last = -1, through = null, minSeen = null;
    for (var i = 0; i < dates.length; i++) {
      var dv = ncCellDateIso_(dates[i][0]);
      if (!dv) continue;
      if (through === null || dv > through) through = dv;
      if (minSeen === null || dv < minSeen) minSeen = dv;
      if (dv === date) { if (first < 0) first = i; last = i; }
    }
    var miss = { available: true, found: false,
                 fallbackSource: 'sheet', fallbackThrough: through };
    if (first < 0) {
      if (through && date > through) miss.reason = 'fallback-gap';
      else if (startRow === 2 && minSeen && date < minSeen) {
        miss.reason = 'before-capture'; miss.minDate = minSeen;
      } else miss.reason = 'date-gap';
      return miss;
    }
    var grid = obSheet.getRange(startRow + first, 1, last - first + 1, 12).getDisplayValues();
    var row = null;
    for (var r = 0; r < grid.length; r++) {
      if (String(grid[r][1] == null ? '' : grid[r][1]).trim() === callId) { row = grid[r]; break; }
    }
    if (!row) { miss.reason = 'not-captured'; return miss; }

    // Adapt the sheet row to the Neon column names, then shape it with the
    // SAME function the live path uses -- callee_hash is deliberately NOT
    // carried across (the shaper drops it, and nothing here needs it).
    var call = callerLookupShapeOutbound_({
      call_date: date,
      call_id: String(row[1] == null ? '' : row[1]).trim(),
      agent_name: String(row[3] == null ? '' : row[3]).trim(),
      agent_ext: String(row[4] == null ? '' : row[4]).trim(),
      department: String(row[5] == null ? '' : row[5]).trim(),
      connected: String(row[6] == null ? '' : row[6]).trim().toUpperCase() === 'TRUE',
      talk_seconds: Number(row[7]) || 0,
      ring_seconds: row[8] === '' ? null : (Number(row[8]) || 0),
      attempts: Number(row[9]) || 1,
      call_start: String(row[10] == null ? '' : row[10]).trim(),
      journey: String(row[11] == null ? '' : row[11]).trim(),
    });
    return { available: true, found: true, kind: 'outbound', call: call,
             fallbackSource: 'sheet', fallbackThrough: through };
  } catch (e) {
    Logger.log('outboundCallJourneySheetFallback_ failed (best-effort): '
      + (e && e.message ? e.message : e));
    return { available: false, found: false };
  }
}

function inboundCallJourneySheetFallback_(callId, date, dept, user) {
  try {
    var ss = openSpreadsheet_();
    var sheet = ss.getSheetByName('Inbound Calls');
    if (!sheet) return { available: false, found: false };
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return { available: false, found: false };
    var lastCol = sheet.getLastColumn();
    if (lastCol < 17) return { available: false, found: false };   // pre-extension tab

    // Bounded widening TAIL scan of the date column (the tab is kept
    // date-sorted ascending by the exporter, so a recent date costs
    // O(recent) -- the F9 class).
    var win = INBOUND_JOURNEY_FALLBACK_TAIL_ROWS_;
    var startRow, dates;
    for (;;) {
      startRow = Math.max(2, lastRow - win + 1);
      dates = sheet.getRange(startRow, 1, lastRow - startRow + 1, 1).getDisplayValues();
      var oldest = ncCellDateIso_(dates[0][0]);
      if (startRow === 2 || (oldest && oldest < date)) break;
      win *= 4;
    }
    var first = -1, last = -1, through = null, minSeen = null;
    for (var i = 0; i < dates.length; i++) {
      var d = ncCellDateIso_(dates[i][0]);
      if (!d) continue;
      if (through === null || d > through) through = d;
      if (minSeen === null || d < minSeen) minSeen = d;
      if (d === date) { if (first < 0) first = i; last = i; }
    }

    var miss = { available: true, found: false,
                 fallbackSource: 'sheet', fallbackThrough: through };
    // SEC-7 (broad-scan 2026-09-23): a miss REASON is only for a caller the
    // Neon path would have run UNSCOPED for (company view, admin, allDepts, or
    // a manager whose own Missed report carries this id -- ranUnscoped there).
    // This fallback used to classify every miss before any auth, so a manager
    // probing another dept's call_id could tell 'not-captured' (no such call)
    // from the reason-less gate-closed miss (a call exists) -- an existence
    // oracle the Neon path deliberately closes. The outbound fallback already
    // gates first. Evaluated lazily: the Missed lookup runs only on a miss.
    var reasonOk = function () {
      return !dept || (user && user.role === 'admin') || !!(user && user.allDepts)
          || callIdInDeptMissedReport_(dept, date, callId);
    };
    if (first < 0) {
      if (!reasonOk()) return { available: true, found: false };
      // Classify the miss with the sheet's own coverage (the R7 reason
      // vocabulary, plus 'fallback-gap' for a date past the copy's ceiling
      // -- Neon might have it, the sheet provably does not).
      if (through && date > through) miss.reason = 'fallback-gap';
      else if (startRow === 2 && minSeen && date < minSeen) {
        miss.reason = 'before-capture'; miss.minDate = minSeen;
      } else miss.reason = 'date-gap';
      return miss;
    }

    var width = Math.min(22, lastCol);
    var grid = sheet.getRange(startRow + first, 1, last - first + 1, width).getDisplayValues();
    var row = null;
    for (var r = 0; r < grid.length; r++) {
      if (String(grid[r][1] == null ? '' : grid[r][1]).trim() === callId) { row = grid[r]; break; }
    }
    if (!row) {
      if (!reasonOk()) return { available: true, found: false };   // SEC-7
      miss.reason = 'not-captured'; return miss;
    }

    // ── Auth, both arms, Neon-path order ──
    var entitled = !dept;   // admin / allDepts company view runs unscoped
    if (!entitled) {
      var qSet = {};
      inboundQueuesForDept_(dept).forEach(function (q) {
        qSet[String(q).trim().toLowerCase()] = true;
      });
      var eq = String(row[10] == null ? '' : row[10]).trim().toLowerCase();
      var fq = String(row[11] == null ? '' : row[11]).trim().toLowerCase();
      var fd = String(row[12] == null ? '' : row[12]).trim().toLowerCase();
      var fdSet = {};
      inboundDeptFinalLabels_(dept).forEach(function (l) { fdSet[l] = true; });
      entitled = qSet[eq] === true || qSet[fq] === true
              || (!!fd && fdSet[fd] === true);
      if (!entitled) {
        entitled = (user && user.role === 'admin') || !!(user && user.allDepts)
                || callIdInDeptMissedReport_(dept, date, callId);
      }
      // PC-5: the third arm, mirrored from inboundLinkEntitled_ -- an internal
      // record on the same date linking this call (cols 16 / 20 / 21) that the
      // manager could drill, by the dept sets above or their Missed report.
      if (!entitled && width >= 22) {
        for (var lk = 0; lk < grid.length && !entitled; lk++) {
          var lr = grid[lk];
          if (String(lr[20] == null ? '' : lr[20]).trim() !== callId) continue;
          var lkind = String(lr[21] == null ? '' : lr[21]).trim().toLowerCase();
          if (lkind && lkind !== 'inbound') continue;   // blank kind reads as inbound, as in SQL
          if (String(lr[16] == null ? '' : lr[16]).trim().toUpperCase() !== 'TRUE') continue;
          var leq = String(lr[10] == null ? '' : lr[10]).trim().toLowerCase();
          var lfq = String(lr[11] == null ? '' : lr[11]).trim().toLowerCase();
          var lfd = String(lr[12] == null ? '' : lr[12]).trim().toLowerCase();
          if (qSet[leq] === true || qSet[lfq] === true || (!!lfd && fdSet[lfd] === true)) entitled = true;
          else {
            var lid = String(lr[1] == null ? '' : lr[1]).trim();
            if (lid && callIdInDeptMissedReport_(dept, date, lid)) entitled = true;
          }
        }
      }
      // Reason-less miss for the gate-closed manager, as on the Neon path.
      if (!entitled) return { available: true, found: false };
    }

    var cell = function (idx) { return String(row[idx] == null ? '' : row[idx]).trim(); };
    var numOr = function (idx, dflt) {
      var v = cell(idx); if (v === '') return dflt;
      var n = Number(v); return isNaN(n) ? dflt : n;
    };
    var call = callerLookupShapeCall_({
      call_date:         date,
      call_id:           callId,
      // SEC-7: the Neon path's to_jsonb(c) carries NO insurer (the label is
      // a join to insurance_numbers, shown only in the admin-gated Inbound
      // report and Caller Lookup), so the fallback must not disclose one.
      insurer:           null,
      caller_hash:       cell(3) || null,   // CNH-1: the guard's proof; never shipped
      dial_in_number:    cell(4) || null,
      disposition:       cell(5) || null,
      abandon_stage:     cell(6) || null,
      abandoned_on_hold: cell(7).toUpperCase() === 'TRUE',
      hold_seconds:      numOr(8, 0),
      wait_seconds:      numOr(9, null),
      entry_queue:       cell(10) || null,
      final_queue:       cell(11) || null,
      final_dept:        cell(12) || null,
      num_queues:        numOr(13, 0),
      num_transfers:     numOr(14, 0),
      call_start:        cell(15) || null,
      is_internal:       cell(16).toUpperCase() === 'TRUE',
      journey:           (width >= 22 && cell(17)) ? cell(17) : null,
      origin_agent:      width >= 22 ? (cell(18) || null) : null,
      origin_dept:       width >= 22 ? (cell(19) || null) : null,
      related_call_id:   width >= 22 ? (cell(20) || null) : null,
      related_call_kind: width >= 22 ? (cell(21) || null) : null,
    });
    return { available: true, found: true, call: call,
             fallbackSource: 'sheet', fallbackThrough: through };
  } catch (e) {
    Logger.log('inboundCallJourneySheetFallback_ failed (best-effort): '
      + (e && e.message ? e.message : e));
    return { available: false, found: false };
  }
}

function getInboundReport(req) {
  const scope = inboundResolveRequest_(req);

  const cache = CacheService.getScriptCache();
  // RC-3 (broad-scan 2026-11-24, scan F45): + the DIAL_IN_LABELS dimension
  // (GCA-7's suffix, '' while unset) -- byDialIn / byDialInInsurer carry those
  // labels and the freshness tag does not move when they are edited.
  const cacheKey = INBOUND_CACHE_KEY_PREFIX + ':' + (scope.dept || '__all__')
                 + ':' + scope.from + ':' + scope.to + ':' + ((typeof reportFreshnessTag_ === 'function') ? reportFreshnessTag_() : 'na')
                 + ((typeof dcDialInLabelsTag_ === 'function') ? dcDialInLabelsTag_() : '');
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const p = JSON.parse(cached);
      p.meta.cacheHit = true;
      logReportUsage_('inbound', scope.dept || '(all)', scope.user, true);
      return p;
    }
    catch (e) { /* recompute */ }
  }

  const t0 = Date.now();
  const data = computeInboundReport_(scope);
  data.meta.computeMs = Date.now() - t0;
  data.meta.cacheHit = false;
  // Only cache USABLE payloads. An unavailable result (Neon unreachable /
  // table missing / query error) must NOT be pinned for the 6 h report
  // TTL -- a transient Neon blip would otherwise render the modal
  // "unavailable" for every viewer until the entry expires. Skipping the
  // put means the next request simply retries Neon.
  if (data.meta.available) {
    // RC-4: the 10-minute tier while the window reaches past the per-call data.
    try { cache.put(cacheKey, JSON.stringify(data), inboundCacheTtlFor_(data.meta.dataThrough, scope.to)); }
    catch (e) { Logger.log('InboundReport cache put failed: %s', e); }
  }
  logReportUsage_('inbound', scope.dept || '(all)', scope.user, false);
  return data;
}

/**
 * R11-M (#4b): email the Inbound report (current view) to the CALLER as a
 * styled HTML summary. Same auth + scope as getInboundReport (admin-only while
 * vetted, per-dept via inboundResolveRequest_); recomputes from the same params
 * so the email matches the on-screen report. Charts (daily trend, insurer
 * drill) stay in the web app -- the Insights-email precedent.
 */
function sendInboundReportEmail(req) {
  const scope = inboundResolveRequest_(req);
  const email = (scope.user && scope.user.email) || Session.getActiveUser().getEmail();
  assertReportEmailThrottle_(email);   // SEC-2
  const data = computeInboundReport_(scope);
  if (!data || data.meta.available === false) {
    throw new Error('The Inbound report is unavailable right now — try again shortly.');
  }
  const meta = data.meta || {};
  const k = data.kpis || {};
  const p = data.kpisPrior || {};
  const scopeLabel = meta.companyView ? 'All departments' : (meta.department || '');
  const dateLabel = (meta.from || '') + ' – ' + (meta.to || '');
  const priorLabel = (meta.priorFrom || '') + ' – ' + (meta.priorTo || '');

  // SB-5e (owner 2026-10-28): the email reads like the report since SB-5 --
  // total = answered + rang out / voicemail + hung up (the three
  // dispositions), the middle one shown for the first time, drawn as one
  // bar; on hold and unanswered transfers say why they are not parts of it.
  const total = Number(k.total) || 0;
  const missRate = total ? Math.round((Number(k.missed) || 0) / total * 1000) / 10 : 0;
  const SB_C_ = { ans: '#3d9476', mis: '#e8b49c', abd: '#c66b4b' };
  const ivr = Number(k.abandonedIvr) || 0, dir = Number(k.abandonedDirect) || 0;
  const kpiRows =
      inboundEmailKpiRow_('Inbound calls', fmtNum_(k.total), inboundEmailDelta_(k.total, p.total, true))
    + '<tr><td colspan="2" style="padding:6px 10px 8px;border-bottom:1px solid #eee;">'
    +   ekSplitBarHtml_([{ n: k.answered, color: SB_C_.ans }, { n: k.missed, color: SB_C_.mis }, { n: k.abandoned, color: SB_C_.abd }], total)
    + '</td></tr>'
    + inboundEmailKpiRow_('Answered', fmtNum_(k.answered) + ' (' + (k.answerRate || 0) + '%)', inboundEmailDelta_(k.answered, p.answered, true), SB_C_.ans)
    + inboundEmailKpiRow_('Rang out or went to voicemail', fmtNum_(k.missed) + ' (' + missRate + '%)', inboundEmailDelta_(k.missed, p.missed, false), SB_C_.mis)
    + inboundEmailKpiRow_('Hung up before anyone answered', fmtNum_(k.abandoned) + ' (' + (k.abandonRate || 0) + '%)', inboundEmailDelta_(k.abandoned, p.abandoned, false), SB_C_.abd)
    + ((meta.companyView && (ivr || dir))
      ? inboundEmailKpiRow_('… of them in the phone menu / on a person\u2019s line', fmtNum_(ivr) + ' / ' + fmtNum_(dir), '')
      : '')
    + inboundEmailKpiRow_('Hung up while on hold (after an answer, so inside Answered)', fmtNum_(k.abandonedOnHold), inboundEmailDelta_(k.abandonedOnHold, p.abandonedOnHold, false))
    + inboundEmailKpiRow_('Transfers nobody picked up (an agent\u2019s transfer attempt)', fmtNum_(k.xferUnanswered), inboundEmailDelta_(k.xferUnanswered, p.xferUnanswered, false))
    + inboundEmailKpiRow_('Avg wait', inboundEmailDur_(k.avgWaitSec), inboundEmailDelta_(k.avgWaitSec, p.avgWaitSec, false))
    + inboundEmailKpiRow_('Avg hold', inboundEmailDur_(k.avgHoldSec), '');

  // Round-16 (owner): the EmailKit house style -- the KPI list + breakdown
  // tables ride inside the shared shell (kicker/title header, bulletproof
  // CTA, quiet footer) like every other report email.
  const dashboardUrl = PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '';
  const htmlBody = ekShellHtml_({
    band: { tone: 'neutral', glyph: '&#9776;' },   // R30: uniform banded header
    kicker: 'Call Data · Inbound calls',
    title: scopeLabel,
    subtitle: dateLabel + (meta.priorBeforeCapture ? ' · no comparison' : ' · vs prior ' + priorLabel),
    preheader: scopeLabel + ': ' + fmtNum_(k.total) + ' inbound calls, '
      + (k.abandonRate || 0) + '% abandoned · ' + dateLabel,
    rowsHtml: ekExceptionNoteRow_(meta.exceptionDays)   // EXC-3 (#81)
      + (meta.retentionNotes || []).map(function (t) {   // RH-1 / RH-2
          return ekRow_('<div style="font-size:12px;color:#6b7280;line-height:1.5;">' + escapeHtmlServer_(t) + '</div>', '4px 26px');
        }).join('')
      + ekRow_('<table style="border-collapse:collapse;width:100%;max-width:520px;">' + kpiRows + '</table>')
      + ekRow_(inboundEmailBreakdownTable_('By insurer', data.byInsurer)
          + inboundEmailBreakdownTable_('By advertised line', data.byDialIn), '4px 26px 6px'),
    ctaUrl: dashboardUrl,
    ctaLabel: 'Open the Inbound report',
    footerHtml: 'Requested from the Inbound report — sent only to you. The daily trend + '
      + 'per-insurer drill charts are in the web app. Numbers are from the inbound-calls '
      + 'capture (a different lens than QCD).',
  });

  sendAppEmail_({ to: email,
    subject: 'Inbound Calls Report: ' + dateLabel + ' (' + scopeLabel + ')',
    htmlBody: htmlBody });
  return { to: email };
}

/**
 * RC-4 (broad-scan 2026-11-24, scan F43): GCA-2's rule for the Inbound
 * readers -- the keys are anchored on the latest DQE date, but these read
 * `inbound_calls`, which the daily run writes after DQE (and whose write can
 * fail alone). A window that reaches past the per-call data's last loaded day
 * (`throughIso`) is held on the 10-minute tier, so the late rows show within
 * minutes, not 6 h. Window-aware, unlike the Outbound helper: a window whose
 * days are all loaded keeps the full tier even while the newest day lags.
 * An unreadable through-date keeps the full tier (the pre-RC-4 behaviour).
 */
function inboundCacheTtlFor_(throughIso, toIso) {
  const t = String(throughIso || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return REPORT_CACHE_TTL_SECONDS;
  let need = String(toIso || '');
  let latest = '';
  try { latest = String((typeof getLatestDataDate === 'function') ? (getLatestDataDate() || '') : ''); } catch (e) { latest = ''; }
  if (/^\d{4}-\d{2}-\d{2}$/.test(latest) && (!need || latest < need)) need = latest;
  if (/^\d{4}-\d{2}-\d{2}$/.test(need) && t < need) {
    Logger.log('inbound cache: per-call data is through ' + t + ', the window needs ' + need
      + ' -- held for ' + DEGRADED_CACHE_TTL_SECONDS + ' s, not the 6 h tier.');
    return DEGRADED_CACHE_TTL_SECONDS;
  }
  return REPORT_CACHE_TTL_SECONDS;
}

/**
 * RH-1 / RH-2. PURE but for the retention settings read. The plain-language
 * notes for an Inbound read whose earliest day is `readFromIso` (the prior
 * window's start): the journey horizon (the two transfer figures read the
 * stored call path) and a prior window that starts before capture.
 * -> { notes: [string], journeyHeldFrom: iso|'', priorBeforeCapture: iso|'' }.
 */
function inboundRetentionNotes_(readFromIso, readToIso, coverageStart, heldFromIso) {
  const out = { notes: [], journeyHeldFrom: '', priorBeforeCapture: '' };
  let held = heldFromIso;
  if (held === undefined) held = (typeof neonJourneyHeldFromIso_ === 'function') ? neonJourneyHeldFromIso_() : '';
  if (held && readFromIso && readFromIso < held) {
    out.journeyHeldFrom = held;
    let days = null;
    try { days = neonRetentionSettings_(PropertiesService.getScriptProperties()).journeyDays; } catch (e) { days = null; }
    out.notes.push('Call paths are kept for ' + (days ? days + ' days' : 'a limited time') + ', so for days before '
      + held + ' the two transfer figures (hung up while on hold, and transfers nobody picked up) may be counted the '
      + 'older way. Compare them across that date with care.');
  }
  if (coverageStart && readFromIso && readFromIso < coverageStart) {
    out.priorBeforeCapture = coverageStart;
    out.notes.push('No comparison: the prior period (' + readFromIso + ' to ' + (readToIso || '') + ') starts before '
      + 'the inbound records begin (' + coverageStart + '), so no change vs prior is shown.');
  }
  return out;
}

function fmtNum_(n) { return String(Number(n) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function inboundEmailDur_(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(sec / 60), s = sec % 60;
  return m + ':' + String(s).padStart(2, '0');
}
function inboundEmailDelta_(cur, prev, goodUp) {
  if (prev === undefined || prev === null) return '';   // RH-2: no prior window, no change
  cur = Number(cur) || 0; prev = Number(prev) || 0;
  if (prev === 0 && cur === 0) return '';
  const dp = prev === 0 ? 100 : Math.round(((cur - prev) / prev) * 100);
  if (dp === 0) return '<span style="color:#9ca3af;font-size:11px;"> flat</span>';
  const up = dp > 0;
  const color = (up === goodUp) ? '#3d9476' : '#c66b4b';
  return '<span style="color:' + color + ';font-size:11px;"> ' + (up ? '▲+' : '▼') + dp + '% vs prior</span>';
}
function inboundEmailKpiRow_(label, value, deltaHtml, swatch) {
  // SB-5e: `swatch` = the bar colour this row is a part of (a small key).
  return '<tr>'
    + '<td style="padding:6px 10px;border-bottom:1px solid #eee;color:#6b7280;font-size:13px;">'
    +   (swatch ? '<span style="display:inline-block;width:9px;height:9px;background:' + swatch + ';margin-right:6px;"></span>' : '')
    +   escapeHtmlServer_(label) + '</td>'
    + '<td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;font-weight:700;font-size:14px;">'
    +   escapeHtmlServer_(String(value)) + (deltaHtml || '') + '</td>'
    + '</tr>';
}
function inboundEmailBreakdownTable_(title, rows) {
  rows = (rows || []).slice(0, 10);
  if (!rows.length) return '';
  const body = rows.map(function (r) {
    const name = r.label || r.insurer || r.number || r.dial_in || '(none)';
    const calls = Number(r.calls) || 0;
    const ab = Number(r.abandoned) || 0;
    const abPct = calls > 0 ? ((ab / calls) * 100).toFixed(1) + '%' : '–';
    return '<tr>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;font-size:13px;">' + escapeHtmlServer_(String(name)) + '</td>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-size:13px;">' + fmtNum_(calls) + '</td>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-size:13px;">' + fmtNum_(r.answered) + '</td>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-size:13px;">' + fmtNum_(ab) + '</td>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-size:13px;color:' + (calls > 0 && (ab / calls) * 100 >= ABANDON_STANDARD_PCT ? '#c66b4b' : '#6b7280') + ';">' + abPct + '</td>'
      + '</tr>';
  }).join('');
  return '<h3 style="margin:18px 0 6px;font-size:14px;color:#374151;">' + escapeHtmlServer_(title) + '</h3>'
    + '<table style="border-collapse:collapse;width:100%;max-width:560px;">'
    + '<thead><tr>'
    +   '<th style="text-align:left;padding:5px 8px;border-bottom:2px solid #ddd;font-size:11px;color:#6b7280;">Name</th>'
    +   '<th style="text-align:right;padding:5px 8px;border-bottom:2px solid #ddd;font-size:11px;color:#6b7280;">Calls</th>'
    +   '<th style="text-align:right;padding:5px 8px;border-bottom:2px solid #ddd;font-size:11px;color:#6b7280;">Answered</th>'
    +   '<th style="text-align:right;padding:5px 8px;border-bottom:2px solid #ddd;font-size:11px;color:#6b7280;">Abandoned</th>'
    +   '<th style="text-align:right;padding:5px 8px;border-bottom:2px solid #ddd;font-size:11px;color:#6b7280;">Abd %</th>'
    + '</tr></thead><tbody>' + body + '</tbody></table>';
}

/**
 * S2C-2 (owner rulings 2026-09-28): TRANSFER ABANDONS count for the transfer's
 * TARGET dept. A customer call (answered, not internal, in the work window)
 * is a transfer abandon when exactly ONE internal-origin record links to it
 * (related_call_id = its call_id, kind inbound -- set at capture by the R11-N
 * matcher or the Round-16b concurrent-call match: the agent dialed that queue
 * WHILE on this call) that was NOT answered, AND either
 *   - the caller hung up ON HOLD (a warm transfer the target never picked
 *     up), or
 *   - that transfer record itself ABANDONED: the caller was put through to
 *     the target queue and hung up there. Once called a "blind" transfer, but
 *     the owner's 2026-09-28 sample showed these callers were usually held
 *     first -- the phone system just did not flag the hang-up as on hold --
 *     so the tool and tile say "hung up in the target queue".
 * The linked record's entry_queue is the target. AND the caller must have
 * hung up: their call ended no later than the transfer attempt (+
 * XFER_CALLER_END_SLACK_SEC_) -- see inboundJourneyEndSql_.
 *
 * UNIQUE-link-only, like the capture's matcher: two unanswered transfers on
 * one call count nowhere new rather than guess. The CDR cannot tell a
 * transfer from a consult ("let me ask Sales"); both are the ruling's case.
 *
 * Driven FROM the few internal records and joined back to the customer row by
 * primary key -- a correlated lookup per ANSWERED row (thousands a window)
 * would scan each day's rows once per call.
 *
 * Returns a json subselect { out, in } for one window:
 *   dept view (`deptPred` = inboundDeptPredicate_'s ' AND (...)' fragment):
 *     out = ON-HOLD abandons in this dept's scope (its agent answered) whose
 *           target is NOT one of its queues -> no longer counted here;
 *     in  = transfer abandons whose target IS one of its queues and that were
 *           not already counted here (a blind one never was; an on-hold one
 *           was only if the dept answered it).
 *   company view (no `deptPred`): out = 0 (an on-hold move nets to zero),
 *     in = the BLIND ones, which no scope counted before.
 */
// S2C-2 refinement (owner's sample, 2026-09-28): the caller must actually have
// HUNG UP. A transfer record "abandons" whenever its CALLER -- the AGENT, on a
// warm-transfer consult -- hangs up unanswered, and an agent who gives up on
// the target queue goes back to the customer. So a transfer abandon counts
// only when the customer's own call ENDED no later than the transfer attempt
// did (plus this slack for teardown / an agent noticing a hang-up). Ends come
// from the stored journeys: max(t + secs) over each record's OWN events
// (the synthetic transfer:true events are excluded). No journey -> unknown ->
// not counted (conservative).
var XFER_CALLER_END_SLACK_SEC_ = 30;

/** SQL: a journey column's end, in seconds after midnight (raw PST), or NULL. */
function inboundJourneyEndSql_(col) {
  return '(SELECT max((split_part(e->>\'t\', \':\', 1))::int * 3600'
    + ' + (split_part(e->>\'t\', \':\', 2))::int * 60 + (split_part(e->>\'t\', \':\', 3))::int'
    + " + CASE WHEN (e->>'secs') ~ '^[0-9]+$' THEN (e->>'secs')::int ELSE 0 END)"
    + ' FROM json_array_elements(CASE WHEN ' + col + " LIKE '[%' THEN " + col + "::json ELSE '[]'::json END) e"
    + " WHERE (e->>'t') ~ '^[0-9]{1,2}:[0-9]{2}:[0-9]{2}$' AND COALESCE(e->>'transfer', '') <> 'true')";
}

/** PURE twin of inboundJourneyEndSql_ for the sample tool (journey JSON text -> seconds | null). */
function xferJourneyEndSec_(journeyText) {
  var ev;
  try { ev = JSON.parse(String(journeyText || '')); } catch (e) { return null; }
  if (!Array.isArray(ev)) return null;
  var end = null;
  ev.forEach(function (e) {
    if (!e || e.transfer === true) return;
    var m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(e.t || ''));
    if (!m) return;
    var sec = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (/^\d+$/.test(String(e.secs)) ? +e.secs : 0);
    if (end === null || sec > end) end = sec;
  });
  return end;
}

function inboundXferTallySql_(fromIso, toIso, deptPred, deptQueues, excSql) {
  const qList = (deptQueues && deptQueues.length)
    ? deptQueues.map(function (q) { return inboundSqlLit_(String(q).trim().toLowerCase()); }).join(',')
    : 'NULL';
  const predExpr = deptPred ? String(deptPred).replace(/^\s*AND\s+/, '') : '';
  const xf = 'SELECT min(lower(trim(x.entry_queue))) AS xt, '
    + "bool_or(x.disposition = 'abandoned') AS xab, "
    + 'bool_or(COALESCE(c.abandoned_on_hold, false)) AS oh, '
    // The caller HUNG UP: their call ended no later than the transfer attempt.
    + 'bool_or(COALESCE(' + inboundJourneyEndSql_('c.journey') + ' <= '
    +   inboundJourneyEndSql_('x.journey') + ' + ' + XFER_CALLER_END_SLACK_SEC_ + ', false)) AS hung'
    + (predExpr ? ', bool_or(COALESCE((' + predExpr + '), false)) AS ind' : '')
    + ' FROM inbound_calls x JOIN inbound_calls c'
    + ' ON c.call_date = x.call_date AND c.call_id = x.related_call_id'
    + " WHERE x.call_date BETWEEN '" + fromIso + "'::date AND '" + toIso + "'::date"
    + (excSql ? String(excSql).replace(/c\.call_date/g, 'x.call_date') : '')   // EXC-2 (#81)
    + ' AND COALESCE(x.is_internal, false)'
    + " AND COALESCE(x.related_call_kind, 'inbound') = 'inbound'"
    + " AND x.disposition <> 'answered' AND COALESCE(trim(x.entry_queue), '') <> ''"
    + " AND c.disposition = 'answered' AND COALESCE(c.is_internal, FALSE) = FALSE"
    + ' AND ' + inboundWindowClause_(true)
    + ' GROUP BY c.call_date, c.call_id HAVING count(*) = 1';
  if (!predExpr) {
    return "(SELECT json_build_object('out', 0, 'in', count(*) FILTER (WHERE NOT s.oh AND s.xab AND s.hung))"
      + ' FROM (' + xf + ') s)';
  }
  return '(SELECT json_build_object('
    + "'out', count(*) FILTER (WHERE s.oh AND s.hung AND s.ind AND s.xt NOT IN (" + qList + ')), '
    + "'in', count(*) FILTER (WHERE (s.oh OR s.xab) AND s.hung AND s.xt IN (" + qList + ') AND NOT (s.oh AND s.ind))'
    + ') FROM (' + xf + ') s)';
}

/**
 * PURE. Applies the S2C-2 tallies to a shaped KPI block. The "Abandoned on
 * hold" tile becomes "callers who hung up on hold or during a transfer,
 * charged to this dept": on-hold transfer abandons move to the target, blind
 * ones are added there. total / answered / abandoned are NOT touched -- the
 * answering dept did answer the call, and a count added to "Abandoned" with
 * no matching call in "total" would bend the abandon RATE.
 */
function inboundApplyXferTallies_(k, t) {
  const out = Number(t && t.out) || 0, inn = Number(t && t.in) || 0;
  k.onHoldTransferOut = out;
  k.onHoldTransferIn = inn;
  k.abandonedOnHold = Math.max(0, (Number(k.abandonedOnHold) || 0) - out) + inn;
  return k;
}

// ---------------------------------------------------------------------------
// S2C-6 (owner ruling 2026-09-28): "Transfers not answered" -- a SEPARATE
// figure from "Abandoned on hold", measured the way QCD measures it.
//
// CSRs are told to drop a transfer attempt after ~2 minutes on hold when the
// target never picks up, and QCD counts that dropped attempt as an abandon for
// the TARGET queue. "Abandoned on hold" deliberately does not (it means the
// CALLER hung up -- the v14 rule), so this is its own tile: every internal
// call (is_internal, the originator dialled one of this dept's queues) that
// was ABANDONED with a queue wait past QCD's threshold, whether or not it was
// tied to a customer call (a colleague asking for help counts too, as in QCD).
//
//   * Threshold: QCD's `waitDec > time1Min` (autoImport.js) -- STRICTLY more
//     than 60 s. QCD has no "missed" state, so a missed internal call (rang,
//     nobody answered, not flagged abandoned) is not counted either.
//   * Wait: the record's OWN queue legs (journey kind 'queue', the synthetic
//     transfer:true events excluded) -- the time the attempt sat in the
//     target queue. wait_seconds is only the fallback: an internal call has
//     no IVR, but its first leg can be a colleague's on a shared tree.
//   * Scope: the work window (inboundWindowClause_), like every Inbound
//     figure. QCD's own edges differ slightly (start > 6:30 AND end < 3:00);
//     the settled QCD-vs-inbound gap note in known-issues covers why the two
//     are never shown side by side as equal.
//   * Overlap is by design: a transfer the caller hung up on appears in
//     BOTH tiles -- one counts callers lost, this one counts attempts the
//     target never answered.
var XFER_UNANSWERED_MIN_WAIT_SEC_ = 60;

/** SQL: a record's own queue time in seconds (max over its non-transfer queue events), or NULL. */
function inboundQueueWaitSql_(col) {
  return "(SELECT max((e->>'secs')::int)"
    + ' FROM json_array_elements(CASE WHEN ' + col + " LIKE '[%' THEN " + col + "::json ELSE '[]'::json END) e"
    + " WHERE e->>'kind' = 'queue' AND COALESCE(e->>'transfer', '') <> 'true'"
    + " AND (e->>'secs') ~ '^[0-9]+$')";
}

/** PURE twin of inboundQueueWaitSql_ (journey JSON text -> seconds | null). */
function xferQueueWaitSec_(journeyText) {
  var ev;
  try { ev = JSON.parse(String(journeyText || '')); } catch (e) { return null; }
  if (!Array.isArray(ev)) return null;
  var w = null;
  ev.forEach(function (e) {
    if (!e || e.kind !== 'queue' || e.transfer === true || !/^\d+$/.test(String(e.secs))) return;
    if (w === null || +e.secs > w) w = +e.secs;
  });
  return w;
}

/**
 * SQL for the S2C-6 tally over [fromIso, toIso]: { n, linked }. `deptQueues`
 * empty -> the company view (every queue); otherwise the attempt's entry
 * queue must be one of the dept's (case-insensitive, the B-4 rule).
 */
function inboundXferUnansweredSql_(fromIso, toIso, deptQueues, companyView, excSql) {
  const qList = (deptQueues && deptQueues.length)
    ? deptQueues.map(function (q) { return inboundSqlLit_(String(q).trim().toLowerCase()); }).join(',')
    : 'NULL';
  return "(SELECT json_build_object('n', count(*), "
    + "'linked', count(*) FILTER (WHERE c.related_call_id IS NOT NULL))"
    + " FROM inbound_calls c WHERE c.call_date BETWEEN '" + fromIso + "'::date AND '" + toIso + "'::date"
    + (excSql || '')   // EXC-2 (#81)
    + ' AND COALESCE(c.is_internal, false)'
    + " AND c.disposition = 'abandoned' AND COALESCE(trim(c.entry_queue), '') <> ''"
    + (companyView ? '' : ' AND lower(trim(c.entry_queue)) IN (' + qList + ')')
    + ' AND ' + inboundWindowClause_(true)
    + ' AND COALESCE(' + inboundQueueWaitSql_('c.journey') + ', c.wait_seconds, 0) > ' + XFER_UNANSWERED_MIN_WAIT_SEC_
    + ')';
}

/** PURE. Applies the S2C-6 tally to a shaped KPI block (touches only its own two fields). */
function inboundApplyXferUnanswered_(k, t) {
  k.xferUnanswered = Number(t && t.n) || 0;
  k.xferUnansweredLinked = Number(t && t.linked) || 0;
  return k;
}

var XFER_SAMPLE_MAX_ = 25;
var XFER_SAMPLE_DEFAULT_DAYS_ = 10;   // inside the ~14-day Call_Legs window, so the legs can be eyeballed

/**
 * S2C-2 SAMPLE CHECK (editor-run, admin-gated, READ-ONLY). Lists the on-hold
 * abandons the Inbound report now charges to a transfer's TARGET dept, so the
 * owner can eyeball real calls before trusting the new numbers.
 *
 * Window: `XFER_SAMPLE_FROM` / `XFER_SAMPLE_TO` Script Properties, else the
 * last XFER_SAMPLE_DEFAULT_DAYS_ days through yesterday -- kept inside the
 * Call_Legs retention so each call's legs can still be opened in the CDR
 * Import spreadsheet (`Call_Legs_<date>`, search the call id).
 *
 * Logs, in order: the MOVED count by (answering label -> target queue ->
 * target dept); the three NOT-moved neighbours worth knowing about (target
 * answered, more than one unanswered transfer = ambiguous, on hold to the same
 * dept, not abandoned, and the caller who stayed on the line); then up to XFER_SAMPLE_MAX_ moved calls
 * with both call ids. Then the S2C-6 section: the "Transfers not answered"
 * attempts (xferUnansweredTally_, the tile's rule) by queue and dept, what
 * was not counted, and up to XFER_SAMPLE_MAX_ of them. Call ids, times, queue
 * names and org labels only -- no caller number, name or hash (the
 * vetting-tool convention).
 */
function sampleTransferAbandons() {
  assertAdmin_();
  const props = PropertiesService.getScriptProperties();
  const tz = Session.getScriptTimeZone();
  const day = function (offset) {
    return Utilities.formatDate(new Date(Date.now() + offset * 86400000), tz, 'yyyy-MM-dd');
  };
  const from = String(props.getProperty('XFER_SAMPLE_FROM') || '').trim() || day(-XFER_SAMPLE_DEFAULT_DAYS_);
  const to = String(props.getProperty('XFER_SAMPLE_TO') || '').trim() || day(-1);
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    Logger.log('sampleTransferAbandons: bad window %s..%s (XFER_SAMPLE_FROM/_TO must be YYYY-MM-DD).', from, to);
    return null;
  }
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) { Logger.log('sampleTransferAbandons: Neon unreachable -- nothing to sample.'); return null; }
  try {
    // One pass over the customer calls that could move: answered, not
    // internal, in the work window. `ux` = unanswered inbound-kind links.
    const base = "c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date"
      + ' AND ' + inboundWindowClause_(true) + ' AND COALESCE(c.is_internal, FALSE) = FALSE'
      + " AND c.disposition = 'answered'";
    const links = '(SELECT json_agg(json_build_object('
      + "'id', x.call_id, 'q', lower(trim(x.entry_queue)), 'disp', x.disposition, 'j', x.journey) ORDER BY x.call_start, x.call_id) "
      + 'FROM inbound_calls x WHERE x.call_date = c.call_date AND COALESCE(x.is_internal, false) '
      + "AND x.related_call_id = c.call_id AND COALESCE(x.related_call_kind, 'inbound') = 'inbound' "
      + "AND COALESCE(trim(x.entry_queue), '') <> '')";
    const sql = "SELECT COALESCE(json_agg(t ORDER BY t.d, t.s), '[]')::text AS j FROM ("
      + 'SELECT c.call_date::text AS d, c.call_start AS s, c.call_id AS id, c.final_dept AS fd, '
      + 'COALESCE(c.abandoned_on_hold, false) AS oh, c.hold_seconds AS hold, c.journey AS cj, ' + links + ' AS l '
      + 'FROM inbound_calls c WHERE ' + base + ') t WHERE t.l IS NOT NULL';
    const st = conn.createStatement();
    const rs = st.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'inbound-xfer-sample');
    rs.close(); st.close();
    const out = xferSampleTally_(JSON.parse(json || '[]'), obCallbackDeptMapSafe_(), inboundDeptFinalLabels_);
    Logger.log('sampleTransferAbandons %s..%s -- READ-ONLY. Callers who hung up during an UNANSWERED transfer -- on hold, or after being put through to the target queue -- count for the TARGET dept.', from, to);
    // Counts go through String(): Logger's %s renders a bare JS number as "28.0".
    const n = function (x) { return String(Number(x) || 0); };
    const hms = function (sec) {
      if (sec == null) return '?';
      const p = function (v) { return (v < 10 ? '0' : '') + v; };
      return p(Math.floor(sec / 3600)) + ':' + p(Math.floor(sec % 3600 / 60)) + ':' + p(sec % 60);
    };
    Logger.log('COUNTED for the target: %s call(s).', n(out.moved.length));
    Object.keys(out.byRoute).sort().forEach(function (k) { Logger.log('   %s : %s', k, n(out.byRoute[k])); });
    Logger.log('NOT counted: %s target answered (caller on hold); %s ambiguous (2+ unanswered transfers); %s on-hold transfer to the SAME dept (already counted there); %s transfer not abandoned and caller not on hold; %s CALLER STAYED ON THE LINE after the transfer attempt ended (the agent gave up on the target and went back to the caller -- not a caller abandon).',
      n(out.targetAnswered), n(out.ambiguous), n(out.sameDept), n(out.notAbandoned), n(out.callerStayed));
    out.moved.slice(0, XFER_SAMPLE_MAX_).forEach(function (m) {
      Logger.log('   %s %s  [%s] customer call %s (answered by "%s", held %ss, caller off %s) -> transfer call %s to %s [%s] %s, attempt ended %s',
        m.date, m.start || '(no time)', m.shape, m.callId, m.finalDept || '?', m.holdSec == null ? '?' : n(m.holdSec),
        hms(m.callerEndSec), m.xferId, m.targetQueue, m.targetDepts.join(' + ') || 'NO DEPT', m.xferDisp, hms(m.xferEndSec));
    });
    if (out.moved.length > XFER_SAMPLE_MAX_) Logger.log('   ... and %s more.', n(out.moved.length - XFER_SAMPLE_MAX_));
    out.stayed.slice(0, 10).forEach(function (m) {
      Logger.log('   (stayed) %s  customer call %s: caller off %s, transfer call %s to %s ended %s',
        m.date, m.callId, hms(m.callerEndSec), m.xferId, m.targetQueue, hms(m.xferEndSec));
    });

    // S2C-6: the separate "Transfers not answered" tile -- every unanswered
    // internal call into a queue, linked to a customer call or not.
    const uSql = "SELECT COALESCE(json_agg(t ORDER BY t.d, t.s), '[]')::text AS j FROM ("
      + 'SELECT c.call_date::text AS d, c.call_start AS s, c.call_id AS id, lower(trim(c.entry_queue)) AS q, '
      + 'c.disposition AS disp, (c.related_call_id IS NOT NULL) AS linked, c.wait_seconds AS ws, c.journey AS j '
      + "FROM inbound_calls c WHERE c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date"
      + " AND COALESCE(c.is_internal, false) AND c.disposition <> 'answered'"
      + " AND COALESCE(trim(c.entry_queue), '') <> '' AND " + inboundWindowClause_(true) + ') t';
    const ust = conn.createStatement();
    const urs = ust.executeQuery(uSql);
    const uJson = urs.next() ? urs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(uJson ? uJson.length : 0, 'inbound-xfer-sample');
    urs.close(); ust.close();
    const u = xferUnansweredTally_(JSON.parse(uJson || '[]'), obCallbackDeptMapSafe_());
    out.unanswered = u;
    Logger.log('TRANSFERS NOT ANSWERED (separate tile, QCD rule: abandoned AND queue wait > %ss): %s counted -- %s tied to a customer call, %s not (colleague calls).',
      n(XFER_UNANSWERED_MIN_WAIT_SEC_), n(u.counted.length), n(u.linked), n(u.counted.length - u.linked));
    Object.keys(u.byQueue).sort().forEach(function (k) { Logger.log('   %s : %s', k, n(u.byQueue[k])); });
    Logger.log('NOT counted: %s abandoned within %ss (under the threshold); %s missed, not abandoned (QCD has no missed state); %s with no queue time recorded.',
      n(u.underThreshold), n(XFER_UNANSWERED_MIN_WAIT_SEC_), n(u.missed), n(u.noWait));
    u.counted.slice(0, XFER_SAMPLE_MAX_).forEach(function (m) {
      Logger.log('   %s %s  transfer call %s to %s [%s] waited %ss%s',
        m.date, m.start || '(no time)', m.callId, m.queue, m.depts.join(' + ') || 'NO DEPT', n(m.waitSec),
        m.linked ? ' (tied to a customer call)' : '');
    });
    if (u.counted.length > XFER_SAMPLE_MAX_) Logger.log('   ... and %s more.', n(u.counted.length - XFER_SAMPLE_MAX_));
    return out;
  } finally {
    try { conn.close(); } catch (ce) { /* already closed */ }
  }
}

/**
 * PURE (inbound-xfer-abandon.test.js): the S2C-6 rule for the sample tool --
 * the SAME wait (own queue legs, else wait_seconds) and threshold as
 * inboundXferUnansweredSql_. Rows: { d, s, id, q, disp, linked, ws, j }.
 */
function xferUnansweredTally_(rows, deptMap) {
  const deptsOf = {};
  ((deptMap && deptMap.pairs) || []).forEach(function (p) {
    const q = String(p.queue || '').trim().toLowerCase();
    (deptsOf[q] = deptsOf[q] || []).push(p.dept);
  });
  const out = { counted: [], linked: 0, underThreshold: 0, missed: 0, noWait: 0, byQueue: {} };
  (rows || []).forEach(function (r) {
    if (r.disp !== 'abandoned') { out.missed++; return; }
    var w = xferQueueWaitSec_(r.j);
    if (w == null && r.ws != null && r.ws !== '') w = Number(r.ws);
    if (w == null || isNaN(w)) { out.noWait++; return; }
    if (!(w > XFER_UNANSWERED_MIN_WAIT_SEC_)) { out.underThreshold++; return; }
    const depts = deptsOf[r.q] || [];
    out.counted.push({ date: r.d, start: r.s || null, callId: r.id, queue: r.q, depts: depts,
                       waitSec: w, linked: !!r.linked });
    if (r.linked) out.linked++;
    const key = r.q + ' (' + (depts.join(' + ') || 'NO DEPT') + ')';
    out.byQueue[key] = (out.byQueue[key] || 0) + 1;
  });
  return out;
}

/** obCallbackDeptMap_ (OutboundReport.gs) or an empty map -- the tool degrades to "NO DEPT", never throws. */
function obCallbackDeptMapSafe_() {
  try { return (typeof obCallbackDeptMap_ === 'function') ? obCallbackDeptMap_() : { pairs: [] }; }
  catch (e) { return { pairs: [] }; }
}

/**
 * PURE (inbound-xfer-abandon.test.js): classifies the tool's rows with the
 * SAME rule as inboundXferTallySql_ -- exactly one unanswered link, and the
 * caller was on hold OR that transfer abandoned -> counted for that link's
 * queue. An on-hold one to the answering dept's own queue moves nothing (it
 * was already counted there); a blind one there is still NEWLY counted.
 */
function xferSampleTally_(rows, deptMap, labelsOf) {
  const qDepts = {};
  ((deptMap && deptMap.pairs) || []).forEach(function (p) {
    (qDepts[p.queue] || (qDepts[p.queue] = [])).push(p.dept);
  });
  const out = { moved: [], byRoute: {}, targetAnswered: 0, ambiguous: 0, sameDept: 0, notAbandoned: 0,
                callerStayed: 0, stayed: [] };
  (rows || []).forEach(function (r) {
    const unans = (r.l || []).filter(function (x) { return x.disp !== 'answered'; });
    if (!unans.length) { if (r.oh) out.targetAnswered++; return; }
    if (unans.length > 1) { out.ambiguous++; return; }
    const x = unans[0];
    // Not on hold AND the transfer did not abandon (e.g. it went to
    // voicemail): the caller did not hang up on us -- not a transfer abandon.
    if (!r.oh && x.disp !== 'abandoned') { out.notAbandoned++; return; }
    // The caller must have HUNG UP (inboundJourneyEndSql_'s rule, in JS).
    const callerEndSec = xferJourneyEndSec_(r.cj);
    const xferEndSec = xferJourneyEndSec_(x.j);
    if (callerEndSec == null || xferEndSec == null
        || callerEndSec > xferEndSec + XFER_CALLER_END_SLACK_SEC_) {
      out.callerStayed++;
      out.stayed.push({ date: r.d, callId: r.id, xferId: x.id, targetQueue: x.q,
                        callerEndSec: callerEndSec, xferEndSec: xferEndSec });
      return;
    }
    const depts = (qDepts[x.q] || []).slice();
    // An ON-HOLD transfer to one of the answering dept's OWN queues moves
    // nothing (the report's `out` needs a target outside the dept's queues).
    const fd = String(r.fd == null ? '' : r.fd).trim().toLowerCase();
    if (r.oh && fd && labelsOf && depts.some(function (d) { return (labelsOf(d) || []).indexOf(fd) !== -1; })) {
      out.sameDept++;
      return;
    }
    const m = { date: r.d, start: r.s || null, callId: r.id, finalDept: r.fd || null,
                shape: r.oh ? 'on hold' : 'in target queue',
                callerEndSec: callerEndSec, xferEndSec: xferEndSec,
                holdSec: r.hold == null ? null : Number(r.hold), xferId: x.id, targetQueue: x.q,
                targetDepts: depts, xferDisp: x.disp };
    out.moved.push(m);
    const k = m.shape + ': ' + (r.fd || '(no label)') + ' -> ' + x.q + ' (' + (depts.join(' + ') || 'NO DEPT') + ')';
    out.byRoute[k] = (out.byRoute[k] || 0) + 1;
  });
  return out;
}

/** EXC-3 (#81): the note list ([{date, reason}]) for an inbound scope's window, or undefined. */
function inboundExcNote_(scope) {
  return (typeof exceptionDaysNoteFor_ === 'function')
    ? exceptionDaysNoteFor_(scope.from, scope.to, scope.dept || null) : undefined;
}

/** EXC-2 (#81): the exception-day clause on c.call_date ('' when none, or Util.gs is not loaded). */
function inboundExcSql_(from, to, dept) {
  return (typeof exceptionNotInSql_ === 'function') ? exceptionNotInSql_('c.call_date', from, to, dept) : '';
}

function computeInboundReport_(scope) {
  const from = scope.from, to = scope.to;
  const empty = emptyInboundReport_(scope);
  // Dept view with no mapped queues: nothing can attribute via the
  // entry-queue arm (the final_dept carve-out could still, but an
  // unmapped dept almost certainly isn't wired up yet) -- mirror QCD's
  // "No queues mapped" hint instead of running a query that returns ~0.
  if (!scope.companyView && scope.deptQueues.length === 0) {
    empty.meta.unmapped = true;
    return empty;
  }
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) { empty.meta.available = false; return empty; }

    // Comparison window: immediately-preceding same-length window via the
    // shared INV-28 implementation (Data.gs). Derived from the validated
    // from/to, so inlining its ISO strings below is as safe as inlining
    // from/to themselves.
    const prior = computePriorWindow_(from, to);

    // from/to are validated ISO (isIsoDate_) -> safe to inline; the dept
    // predicate inlines escaped, validated config values. ONE query, ONE
    // getString. caller_hash IS NOT NULL drops anonymous callers from the
    // per-insurer/per-number cuts (they can't be labeled) but they still
    // count in the headline KPIs + per-queue.
    const deptPred = inboundDeptPredicate_(scope.dept, scope.deptQueues);
    // EXC-2 (#81 phase 2): the exception days for this scope leave every
    // figure below -- current AND prior window (the prior already skips an
    // all-department day; a one-department day inside it still has to go).
    // '' with no exception day, so the SQL is exactly what it was.
    const excCur = inboundExcSql_(from, to, scope.dept || null);
    const excPrior = inboundExcSql_(prior.from, prior.to, scope.dept || null);
    // Work-window scope (2026-07). Appending it to `dr`/`priorDr` scopes EVERY
    // sub-select below in one place -- KPIs, byInsurer, byDialIn, byQueue,
    // byDialInInsurer and daily -- so no dept-facing figure can drift out of
    // scope by being added later. `drOutside` feeds the research block only.
    const dateRange = "c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date" + excCur + deptPred;
    // Round-16: internal-origin queue calls (is_internal, journey-only
    // capture) are excluded from EVERY metric surface -- they exist for
    // the Missed report's path drill, not the inbound figures. Same
    // clause on the insurer-daily / heatmap / cell-drill / compare /
    // parity queries; getCallJourney + the missed-report enrichment
    // deliberately KEEP them (serving those calls is the point).
    const dr = dateRange + ' AND ' + inboundWindowClause_(true) + ' AND COALESCE(c.is_internal, FALSE) = FALSE';
    // P3: the prior-window and outside-window ranges carry the SAME internal
    // exclusion as `dr` -- they feed kpisPrior (the R11-M delta chips compared
    // against an internal-excluding current window) and the out-of-window
    // research block, both metric surfaces. They shipped without the clause,
    // so internal-origin queue calls (attributable entry_queue + call_start)
    // inflated the prior side of every delta.
    const drOutside = dateRange + ' AND ' + inboundWindowClause_(false)
                  + ' AND COALESCE(c.is_internal, FALSE) = FALSE';
    const priorDr = "c.call_date BETWEEN '" + prior.from + "'::date AND '" + prior.to
                  + "'::date" + excPrior + deptPred + ' AND ' + inboundWindowClause_(true)
                  + ' AND COALESCE(c.is_internal, FALSE) = FALSE';
    // R5: the derived dial-in agent label reads first_agent, a column the
    // cdr-import capture adds via its idempotent DDL. Guard on its existence
    // so deploying the dashboard BEFORE the next import can't error the
    // whole report (one cheap catalog probe per cold compute).
    let hasFirstAgent = false;
    try {
      const probeSt = conn.createStatement();
      const probeRs = probeSt.executeQuery(
        "SELECT 1 FROM information_schema.columns " +
        "WHERE table_name='inbound_calls' AND column_name='first_agent'");
      hasFirstAgent = probeRs.next();
      probeRs.close(); probeSt.close();
    } catch (probeErr) { hasFirstAgent = false; }
    const kpiSelect = function (range) {
      return "(SELECT json_build_object(" +
            "'total', count(*), " +
            "'answered', count(*) FILTER (WHERE disposition='answered'), " +
            "'abandoned', count(*) FILTER (WHERE disposition='abandoned'), " +
            "'missed', count(*) FILTER (WHERE disposition='missed'), " +
            "'abandonedOnHold', count(*) FILTER (WHERE abandoned_on_hold), " +
            "'abandonedIvr', count(*) FILTER (WHERE disposition='abandoned' AND abandon_stage='ivr'), " +
            // R5: 'direct' split out of 'ivr' at capture (an abandon whose leg
            // rang a PERSON is a direct-line abandon, not an IVR one). Old
            // rows keep stage='ivr' until re-imported, so this counts only
            // post-fix data.
            "'abandonedDirect', count(*) FILTER (WHERE disposition='abandoned' AND abandon_stage='direct'), " +
            "'anonymous', count(*) FILTER (WHERE caller_hash IS NULL), " +
            "'avgWaitSec', COALESCE(round(avg(wait_seconds))::int, 0), " +
            "'avgHoldSec', COALESCE(round(avg(NULLIF(hold_seconds,0)))::int, 0)" +
          ") FROM inbound_calls c WHERE " + range + ")";
    };
    const sql =
      "SELECT json_build_object(" +
        "'kpis', " + kpiSelect(dr) + ", " +
        "'kpisPrior', " + kpiSelect(priorDr) + ", " +
        // S2C-2: the transfer-abandon tallies (company view: only the BLIND
        // ones, which no scope counted before -- an on-hold move nets to zero).
        "'xfer', " + inboundXferTallySql_(from, to, deptPred, scope.deptQueues, excCur) + ", " +
        "'xferPrior', " + inboundXferTallySql_(prior.from, prior.to, deptPred, scope.deptQueues, excPrior) + ", " +
        // S2C-6: transfer attempts into our queues nobody answered (QCD's rule).
        "'xferUn', " + inboundXferUnansweredSql_(from, to, scope.deptQueues, scope.companyView, excCur) + ", " +
        "'xferUnPrior', " + inboundXferUnansweredSql_(prior.from, prior.to, scope.deptQueues, scope.companyView, excPrior) + ", " +
        // R12-26b: coverage start (earliest captured inbound call, unscoped)
        // so the client can warn when the requested From predates capture.
        "'coverageStart', (SELECT MIN(call_date)::text FROM inbound_calls), " +
        // RC-4: the per-call data's last loaded day (the TTL and the note below).
        "'dataThrough', (SELECT MAX(call_date)::text FROM inbound_calls), " +
        // Round 4 (owner): LABELED insurers only. The old '(unlabeled)'
        // catch-all lumped every non-insurer caller (patients, doctor
        // offices, ...) into one misleading mega-row -- insurers are a small
        // labeled subset, so the table shows only them now.
        "'byInsurer', (SELECT COALESCE(json_agg(t), '[]') FROM (" +
            "SELECT i.insurance_name AS label, count(*) AS calls, " +
              "count(*) FILTER (WHERE c.disposition='answered') AS answered, " +
              "count(*) FILTER (WHERE c.disposition='abandoned') AS abandoned, " +
              "count(*) FILTER (WHERE c.abandoned_on_hold) AS on_hold, " +
              "COALESCE(round(avg(c.wait_seconds))::int, 0) AS avg_wait " +
            "FROM inbound_calls c JOIN insurance_numbers i ON i.phone_hash=c.caller_hash " +
            "WHERE " + dr + " AND c.caller_hash IS NOT NULL " +
            "GROUP BY 1 ORDER BY calls DESC LIMIT " + (INBOUND_TOP_N + 1) + ") t), " +
        "'byDialIn', (SELECT COALESCE(json_agg(t), '[]') FROM (" +
            "SELECT COALESCE(dial_in_number,'(none)') AS label, count(*) AS calls, " +
              "count(*) FILTER (WHERE disposition='answered') AS answered, " +
              "count(*) FILTER (WHERE disposition='abandoned') AS abandoned, " +
              "COALESCE(round(avg(wait_seconds))::int, 0) AS avg_wait, " +
              // CNH-1: the dial-in guard's proof (Util.gs::dialInVerdict_) -- the
              // group's two extreme caller hashes; dropped before the payload.
              "min(caller_hash) AS ph1, max(caller_hash) AS ph2" +
              // R5: dominant first-rung person per line -- labels an agent's
              // direct DID with its owner (post-parse: DIAL_IN_LABELS map
              // wins for the main lines).
              (hasFirstAgent
                ? ", mode() WITHIN GROUP (ORDER BY first_agent) FILTER (WHERE first_agent IS NOT NULL) AS agent_label "
                : " ") +
            "FROM inbound_calls c WHERE " + dr + " " +
            "GROUP BY 1 ORDER BY calls DESC LIMIT " + (INBOUND_TOP_N + 1) + ") t), " +
        // Round 4 (owner): queue-entered calls only. The old '(none)' row --
        // direct-to-agent/DID calls that never touched a queue, >50% of
        // volume -- swamped the per-queue read; direct traffic has its own
        // report (DirectCallReport).
        "'byQueue', (SELECT COALESCE(json_agg(t), '[]') FROM (" +
            "SELECT entry_queue AS label, count(*) AS calls, " +
              "count(*) FILTER (WHERE disposition='answered') AS answered, " +
              "count(*) FILTER (WHERE disposition='abandoned') AS abandoned, " +
              "COALESCE(round(avg(wait_seconds))::int, 0) AS avg_wait " +
            "FROM inbound_calls c WHERE " + dr + " AND entry_queue IS NOT NULL " +
            "GROUP BY 1 ORDER BY calls DESC LIMIT " + (INBOUND_TOP_N + 1) + ") t), " +
        // Round 4: the cross-cut goes labeled-insurers-only too (same
        // rationale as byInsurer -- an '(unlabeled)' row is every
        // non-insurer caller, not a segment).
        "'byDialInInsurer', (SELECT COALESCE(json_agg(t), '[]') FROM (" +
            "SELECT COALESCE(c.dial_in_number,'(none)') AS dial_in, " +
              "i.insurance_name AS insurer, count(*) AS calls, " +
              "count(*) FILTER (WHERE c.disposition='answered') AS answered, " +
              "count(*) FILTER (WHERE c.disposition='abandoned') AS abandoned, " +
              "min(c.caller_hash) AS ph1, max(c.caller_hash) AS ph2 " +   // CNH-1
            "FROM inbound_calls c JOIN insurance_numbers i ON i.phone_hash=c.caller_hash " +
            "WHERE " + dr + " AND c.caller_hash IS NOT NULL " +
            "GROUP BY 1, 2 ORDER BY calls DESC LIMIT " + (INBOUND_TOP_N + 1) + ") t), " +
        "'daily', (SELECT COALESCE(json_agg(t ORDER BY t.d), '[]') FROM (" +
            "SELECT call_date::text AS d, count(*) AS calls, " +
              "count(*) FILTER (WHERE disposition='abandoned') AS abandoned " +
            "FROM inbound_calls c WHERE " + dr + " GROUP BY 1) t), " +
        // RESEARCH ONLY -- outside the work window, split before/after so the
        // two read differently (before-hours callers largely get answered;
        // after-hours largely abandon against an unstaffed queue). Never a
        // dept metric, never part of the KPIs above.
        "'outsideWindow', (SELECT json_build_object(" +
            "'calls', count(*), " +
            "'abandoned', count(*) FILTER (WHERE disposition='abandoned'), " +
            "'answered', count(*) FILTER (WHERE disposition='answered'), " +
            // PC-9: "before" is before THIS call's start (06:00 for the CSR family).
            "'beforeCalls', count(*) FILTER (WHERE c.call_start < " + inboundWindowStartSql_() + "), " +
            "'beforeAbandoned', count(*) FILTER (WHERE c.call_start < " + inboundWindowStartSql_()
              + " AND disposition='abandoned'), " +
            "'afterCalls', count(*) FILTER (WHERE c.call_start >= '"
              + INBOUND_WORK_WINDOW_PST.end + "'), " +
            "'afterAbandoned', count(*) FILTER (WHERE c.call_start >= '"
              + INBOUND_WORK_WINDOW_PST.end + "' AND disposition='abandoned')" +
          ") FROM inbound_calls c WHERE " + drOutside + ")" +
      ")::text AS j";

    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : null;
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'inbound');
    rs.close(); stmt.close();
    if (!json) { empty.meta.available = false; return empty; }

    const obj = JSON.parse(json);
    // RC-6 (broad-scan 2026-11-24, scan F46): each breakdown is capped at
    // INBOUND_TOP_N rows by calls, and a re-sort on the page, the CSV and the
    // email all worked on the cut set with nothing said. One row past the cap
    // is read, so the cut is KNOWN; the top N by calls are kept (sorted here,
    // not left to json_agg's order).
    const topTruncated = {};
    // CNH-1: a dial-in that may not be shown (a caller's own number on a
    // hand-over row the #104 repair has not reached, or one with no proof)
    // folds into that cut's '(none)' row BEFORE anything else reads the rows.
    // The cut is judged on what the query returned, so a fold cannot hide it.
    const rawLen = { byDialIn: (obj.byDialIn || []).length, byDialInInsurer: (obj.byDialInInsurer || []).length };
    obj.byDialIn = inboundGuardDialInRows_(obj.byDialIn, 'label', null);
    obj.byDialInInsurer = inboundGuardDialInRows_(obj.byDialInInsurer, 'dial_in', 'insurer');
    ['byInsurer', 'byDialIn', 'byQueue', 'byDialInInsurer'].forEach(function (k) {
      if (Array.isArray(obj[k]) && rawLen[k] > INBOUND_TOP_N) topTruncated[k] = true;
      if (Array.isArray(obj[k]) && obj[k].length > INBOUND_TOP_N) {
        topTruncated[k] = true;
        obj[k] = obj[k].slice().sort(function (a, b) { return (Number(b.calls) || 0) - (Number(a.calls) || 0); })
          .slice(0, INBOUND_TOP_N);
      }
    });
    // R5: dial-in display labels. Precedence: the admin-curated
    // DIAL_IN_LABELS map (main lines) > the derived dominant first agent
    // (direct DIDs) > the raw number. Raw number kept in `number` for the
    // hover/CSV.
    const dlMap = inboundDialInLabels_();
    const dialInDisplay = function (num) {
      const digits = String(num == null ? '' : num).replace(/\D/g, '');
      return (digits && dlMap[digits]) || null;
    };
    (Array.isArray(obj.byDialIn) ? obj.byDialIn : []).forEach(function (r) {
      r.number = r.label;
      const mapped = dialInDisplay(r.label);
      if (mapped) r.label = mapped;
      else if (r.agent_label) r.label = r.label + ' · ' + r.agent_label;
    });
    (Array.isArray(obj.byDialInInsurer) ? obj.byDialInInsurer : []).forEach(function (r) {
      const mapped = dialInDisplay(r.dial_in);
      if (mapped) r.dial_in = mapped;
    });
    const kpis = inboundShapeKpis_(obj.kpis);
    let kpisPrior = inboundShapeKpis_(obj.kpisPrior);
    inboundApplyXferTallies_(kpis, obj.xfer);            // S2C-2
    inboundApplyXferTallies_(kpisPrior, obj.xferPrior);
    inboundApplyXferUnanswered_(kpis, obj.xferUn);       // S2C-6
    inboundApplyXferUnanswered_(kpisPrior, obj.xferUnPrior);
    // RH-1 / RH-2 (broad-scan 2026-11-24, scans F3 / F4): what the read reaches
    // that the data no longer holds, said in the payload so the page, the CSV
    // and the email all say it. A prior window that starts before capture
    // compared a whole window with part of one (every change read as growth),
    // so it is dropped, the Outbound tile's rule (6135).
    const retention = inboundRetentionNotes_(prior.from, prior.to, obj.coverageStart || null);
    if (retention.priorBeforeCapture) kpisPrior = null;
    // RC-4 (broad-scan 2026-11-24, scan F43): inbound_calls is written AFTER
    // DQE in the daily run, and its write can fail on its own -- a window
    // reaching past its last loaded day read as a drop, with nothing said.
    const cutNames = { byInsurer: 'By insurer', byDialIn: 'By advertised line', byQueue: 'By entry queue',
                       byDialInInsurer: 'By dial-in \u00d7 insurer' };
    const cut = Object.keys(topTruncated).map(function (k) { return cutNames[k]; });
    if (cut.length) {   // RC-6
      retention.notes.push('The ' + cut.join(', ') + ' table' + (cut.length === 1 ? ' lists' : 's list') + ' only its top '
        + INBOUND_TOP_N + ' rows by calls; more rows exist and are not shown (the totals above count every call).');
    }
    if (obj.dataThrough && to > obj.dataThrough) {
      retention.notes.push('Inbound calls are loaded through ' + obj.dataThrough + ', so the days after it in this window '
        + 'are not in these figures yet.');
    }
    return {
      meta: {
        from: from, to: to, available: true,
        department: scope.dept || null,
        companyView: scope.companyView,
        unmapped: false,
        priorFrom: prior.from, priorTo: prior.to,
        coverageStart: obj.coverageStart || null,   // R12-26b
        dataThrough: obj.dataThrough || null,       // RC-4
        topTruncated: Object.keys(topTruncated).length ? topTruncated : undefined,   // RC-6
        priorBeforeCapture: retention.priorBeforeCapture || undefined,   // RH-2
        journeyHeldFrom: retention.journeyHeldFrom || undefined,         // RH-1
        retentionNotes: retention.notes.length ? retention.notes : undefined,
        rows: kpis.total, generatedAt: new Date().toISOString(),
        exceptionDays: (typeof exceptionDaysNoteFor_ === 'function')   // EXC-2 (#81; absent when none)
          ? exceptionDaysNoteFor_(from, to, scope.dept || null) : undefined,
      },
      kpis: kpis,
      kpisPrior: kpisPrior,
      byInsurer:       Array.isArray(obj.byInsurer)       ? obj.byInsurer       : [],
      byDialIn:        Array.isArray(obj.byDialIn)        ? obj.byDialIn        : [],
      byQueue:         Array.isArray(obj.byQueue)         ? obj.byQueue         : [],
      byDialInInsurer: Array.isArray(obj.byDialInInsurer) ? obj.byDialInInsurer : [],
      daily:           Array.isArray(obj.daily)           ? obj.daily           : [],
      outsideWindow:   inboundShapeOutside_(obj.outsideWindow),
    };
  } catch (e) {
    // Table missing / Neon error -> graceful empty (modal shows "unavailable").
    Logger.log('computeInboundReport_ failed (best-effort): ' + (e && e.message ? e.message : e));
    empty.meta.available = false;
    return empty;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

function inboundShapeKpis_(k) {
  k = k || {};
  const total = Number(k.total) || 0;
  return {
    total:           total,
    answered:        Number(k.answered) || 0,
    abandoned:       Number(k.abandoned) || 0,
    missed:          Number(k.missed) || 0,
    abandonedOnHold: Number(k.abandonedOnHold) || 0,
    onHoldTransferIn: 0,    // S2C-2 (inboundApplyXferTallies_; company view: the blind ones)
    onHoldTransferOut: 0,
    xferUnanswered: 0,      // S2C-6 (inboundApplyXferUnanswered_)
    xferUnansweredLinked: 0,
    abandonedIvr:    Number(k.abandonedIvr) || 0,
    abandonedDirect: Number(k.abandonedDirect) || 0,   // R5 stage split
    anonymous:       Number(k.anonymous) || 0,
    avgWaitSec:      Number(k.avgWaitSec) || 0,
    avgHoldSec:      Number(k.avgHoldSec) || 0,
    abandonRate:     total > 0 ? Math.round((Number(k.abandoned) || 0) / total * 1000) / 10 : 0,
    answerRate:      total > 0 ? Math.round((Number(k.answered) || 0) / total * 1000) / 10 : 0,
  };
}

/**
 * R5: admin-curated labels for the MAIN dial-in lines, from the
 * DIAL_IN_LABELS Script Property (dashboard project; no redeploy to edit).
 * Format: comma-separated `number = Label` pairs, e.g.
 *   "18668646332 = Main CSR Line, 19722281820 = Intake Line"
 * Keys are digit-normalized ('+1 (866) 864-6332' matches too). Tolerant:
 * malformed tokens are dropped silently (the Skip Dates grammar
 * discipline). Direct-DID lines usually don't need an entry -- the derived
 * dominant-first-agent label covers them.
 */
function inboundDialInLabels_() {
  let raw = '';
  try { raw = PropertiesService.getScriptProperties().getProperty('DIAL_IN_LABELS') || ''; }
  catch (e) { return {}; }
  const map = {};
  String(raw).split(',').forEach(function (tok) {
    const i = tok.indexOf('=');
    if (i < 1) return;
    const num = tok.slice(0, i).replace(/\D/g, '');
    const label = tok.slice(i + 1).trim();
    if (num && label) map[num] = label;
  });
  return map;
}

/**
 * CNH-1 (cycle 262 Batch 2, scan F3). Folds every row whose dial-in may not be
 * shown into the '(none)' row of the same cut (and, for the cross-cut, the
 * same `groupField` value): counts add, avg_wait is re-weighted by calls, and
 * the two proof hashes are removed from EVERY row. Rows come back sorted by
 * calls, as the query returned them. PURE apart from the guard's own reads.
 */
function inboundGuardDialInRows_(rows, field, groupField) {
  if (!Array.isArray(rows)) return rows;
  const out = [], fold = [], noneAt = {};
  const gk = function (r) { return groupField ? String(r[groupField] == null ? '' : r[groupField]) : ''; };
  rows.forEach(function (r) {
    const hashes = [r.ph1, r.ph2];
    delete r.ph1; delete r.ph2;
    const v = r[field];
    if (v === '(none)') { noneAt[gk(r)] = r; out.push(r); return; }
    if (dialInVerdict_(v, hashes) === 'line') { out.push(r); return; }
    fold.push(r);
  });
  if (!fold.length) return out;
  fold.forEach(function (r) {
    const t = noneAt[gk(r)];
    if (!t) { r[field] = '(none)'; delete r.agent_label; noneAt[gk(r)] = r; out.push(r); return; }
    const c0 = Number(t.calls) || 0, c1 = Number(r.calls) || 0;
    if (t.avg_wait != null || r.avg_wait != null) {
      t.avg_wait = (c0 + c1) ? Math.round(((Number(t.avg_wait) || 0) * c0 + (Number(r.avg_wait) || 0) * c1) / (c0 + c1)) : 0;
    }
    ['calls', 'answered', 'abandoned'].forEach(function (k) {
      if (t[k] != null || r[k] != null) t[k] = (Number(t[k]) || 0) + (Number(r[k]) || 0);
    });
  });
  return out.map(function (r, i) { return { r: r, i: i }; })
    .sort(function (a, b) { return ((Number(b.r.calls) || 0) - (Number(a.r.calls) || 0)) || (a.i - b.i); })
    .map(function (x) { return x.r; });
}

function emptyInboundReport_(scope) {
  const prior = computePriorWindow_(scope.from, scope.to);
  return {
    meta: {
      from: scope.from, to: scope.to, available: true,
      department: scope.dept || null,
      companyView: scope.companyView,
      unmapped: false,
      priorFrom: prior.from, priorTo: prior.to,
      rows: 0, generatedAt: new Date().toISOString(),
    },
    kpis: inboundShapeKpis_(null),
    kpisPrior: inboundShapeKpis_(null),
    byInsurer: [], byDialIn: [], byQueue: [], byDialInInsurer: [], daily: [],
    outsideWindow: inboundShapeOutside_(null),
  };
}

/**
 * Normalizes the RESEARCH-ONLY out-of-window block. Always present (zeros when
 * absent) so the client never has to null-check, and always separate from
 * `kpis` so an out-of-window call can never reach a dept metric.
 */
function inboundShapeOutside_(o) {
  o = o || {};
  const n = function (v) { return Number(v) || 0; };
  const calls = n(o.calls);
  return {
    calls: calls,
    abandoned: n(o.abandoned),
    answered: n(o.answered),
    abandonedPct: calls ? Math.round((n(o.abandoned) / calls) * 1000) / 10 : 0,
    beforeCalls: n(o.beforeCalls),
    beforeAbandoned: n(o.beforeAbandoned),
    afterCalls: n(o.afterCalls),
    afterAbandoned: n(o.afterAbandoned),
  };
}

/**
 * Per-insurer daily drill-down (decision A: fetched on demand when a
 * row is expanded). Same gate + dept attribution as the main report.
 * `insurer` is the display label from the byInsurer table; the special
 * '(unlabeled)' value selects labeled-hash-less callers. The label is
 * UNTRUSTED free text (admin-entered insurer names) -> bound as a
 * prepared-statement parameter, never inlined.
 *
 * Returns { meta: { from, to, department, insurer, available },
 *           daily: [{ d, calls, abandoned }] } -- the client derives
 * the abandon-rate series from calls/abandoned.
 */
function getInboundInsurerDaily(req) {
  const scope = inboundResolveRequest_(req);
  const insurer = String((req && req.insurer) || '').trim();
  if (!insurer) throw new Error('Insurer is required.');
  if (insurer.length > 200) throw new Error('Insurer label is too long.');

  const cache = CacheService.getScriptCache();
  // hashAgents_ (MD5, INV-36) keeps free-text labels out of the cache key.
  // B2: + the freshness tag. This drill hangs off a byInsurer ROW in the
  // parent report, whose key carries it -- so without it a same-day re-import
  // refreshed the row and left the drill behind it disagreeing for the 6 h TTL.
  const cacheKey = INBOUND_CACHE_KEY_PREFIX + ':daily:' + (scope.dept || '__all__')
                 + ':' + scope.from + ':' + scope.to + ':' + hashAgents_([insurer])
                 + ':' + ((typeof reportFreshnessTag_ === 'function') ? reportFreshnessTag_() : 'na');
  const cached = cache.get(cacheKey);
  if (cached) {
    try { const p = JSON.parse(cached); p.meta.cacheHit = true; return p; }
    catch (e) { /* recompute */ }
  }

  const out = {
    meta: {
      from: scope.from, to: scope.to,
      department: scope.dept || null,
      insurer: insurer, available: true,
      generatedAt: new Date().toISOString(), cacheHit: false,
    },
    daily: [],
  };
  // NEO-5: mirror computeInboundReport_/getInboundHeatmap's unmapped-dept
  // short-circuit. Without it, an unmapped dept ran the query with an
  // entry-queue arm that matches nothing while the answered-on-hold
  // final_dept carve-out could still return rows -- a drill showing data
  // for a dept whose main report says "no queues mapped".
  if (!scope.companyView && scope.deptQueues.length === 0) {
    out.meta.unmapped = true;
    return out;
  }
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) { out.meta.available = false; return out; }

    const deptPred = inboundDeptPredicate_(scope.dept, scope.deptQueues);
    // Same work-window scope as computeInboundReport_ -- this drill hangs off a
    // byInsurer row, so an unscoped drill would not reconcile with the row's
    // own count.
    // EXC-3 (#81): the parent row leaves out this scope's exception days
    // (computeInboundReport_'s excCur), so the drill must too.
    const dr = "c.call_date BETWEEN '" + scope.from + "'::date AND '" + scope.to + "'::date"
             + inboundExcSql_(scope.from, scope.to, scope.dept || null) + ' AND COALESCE(c.is_internal, FALSE) = FALSE'
             + deptPred + ' AND ' + inboundWindowClause_(true);
    const excDaily = inboundExcNote_(scope);
    if (excDaily) out.meta.exceptionDays = excDaily;
    const sql =
      "SELECT COALESCE(json_agg(t ORDER BY t.d), '[]')::text AS j, "
        + "(SELECT MAX(call_date)::text FROM inbound_calls) AS thr FROM (" +   // RC-4
        "SELECT c.call_date::text AS d, count(*) AS calls, " +
          "count(*) FILTER (WHERE c.disposition='abandoned') AS abandoned " +
        "FROM inbound_calls c LEFT JOIN insurance_numbers i ON i.phone_hash=c.caller_hash " +
        "WHERE " + dr + " AND c.caller_hash IS NOT NULL " +
        "AND (CASE WHEN ? = '(unlabeled)' THEN i.insurance_name IS NULL " +
             "ELSE i.insurance_name = ? END) " +
        "GROUP BY 1) t";
    const stmt = conn.prepareStatement(sql);
    stmt.setString(1, insurer);
    stmt.setString(2, insurer);
    const rs = stmt.executeQuery();
    const hasRow = rs.next();
    const json = hasRow ? rs.getString('j') : '[]';
    let thr = null;
    if (hasRow) { try { thr = rs.getString('thr'); } catch (eT) { thr = null; } }
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'inbound-insurer');
    rs.close(); stmt.close();
    const arr = JSON.parse(json || '[]');
    out.daily = Array.isArray(arr) ? arr : [];
    out.meta.dataThrough = thr || null;   // RC-4
    try { cache.put(cacheKey, JSON.stringify(out), inboundCacheTtlFor_(thr, scope.to)); }
    catch (ce) { /* harmless */ }
    return out;
  } catch (e) {
    Logger.log('getInboundInsurerDaily failed (best-effort): ' + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}


// ---------------------------------------------------------------------------
// S1(c): inbound queue-name discovery scan. The RAW queue names actually
// present in Neon `inbound_calls` (entry_queue + final_queue) over the
// lookback window, with distinct-call counts + last-seen dates. This is the
// inbound mirror of DeptConfig's scanQcdQueueNames_: inbound_calls carries
// the phone system's raw names (a DIFFERENT name space from QCD-canonical,
// bridged per dept by the INV-54 `Inbound Queue Aliases`), and until this
// surface existed there was no way to SEE which raw names the data contains
// -- an unaliased name silently fell out of every dept's inbound
// attribution. Consumed by DeptConfig.gs::discoverInboundQueues_ (the Dept
// Config modal's "Discovered inbound queues" section).
//
// Returns null when Neon is unreachable/unconfigured (caller renders an
// "unavailable" note -- distinct from "no rows"), else an array of
// { queue, calls, last_seen } ordered busiest-first.
function scanInboundQueueNames_(lookbackDays) {
  const days = Math.max(1, Number(lookbackDays) || 180);
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return null;
    // count(DISTINCT call_id): a call whose entry and final queue are the
    // same name would otherwise count twice via the UNION ALL.
    const sql =
      "SELECT COALESCE(json_agg(t ORDER BY t.calls DESC), '[]')::text AS j FROM (" +
        "SELECT q.queue AS queue, count(DISTINCT q.call_id) AS calls, " +
          "max(q.call_date)::text AS last_seen FROM (" +
          "SELECT entry_queue AS queue, call_id, call_date FROM inbound_calls " +
            "WHERE call_date >= (CURRENT_DATE - ?::int) AND COALESCE(is_internal, FALSE) = FALSE AND COALESCE(entry_queue,'') <> '' " +
          "UNION ALL " +
          "SELECT final_queue AS queue, call_id, call_date FROM inbound_calls " +
            "WHERE call_date >= (CURRENT_DATE - ?::int) AND COALESCE(is_internal, FALSE) = FALSE AND COALESCE(final_queue,'') <> ''" +
        ") q GROUP BY q.queue) t";
    const stmt = conn.prepareStatement(sql);
    stmt.setInt(1, days);
    stmt.setInt(2, days);
    const rs = stmt.executeQuery();
    const json = rs.next() ? rs.getString('j') : '[]';
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'inbound-scan');
    rs.close(); stmt.close();
    const arr = JSON.parse(json || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    Logger.log('scanInboundQueueNames_ failed (best-effort): ' + (e && e.message ? e.message : e));
    return null;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

// ---------------------------------------------------------------------------
// Batch 8 vetting tool: QCD-vs-inbound abandonment reconciliation.
//
// The parked "QCD-vs-inbound abandonment discrepancy" (different source +
// definitions) is THE stated blocker for un-gating the Inbound / Direct
// reports to managers. This makes it QUANTIFIABLE: for one dept over a date
// range it joins, per day,
//   - QCD Historical Data's Abandoned column (canonical queue space,
//     source='Total Calls' roll-up, read via the source-aware readQcdGrid_),
//     summed over queuesForDept_(dept), against
//   - Neon inbound_calls abandons attributed by the SAME
//     inboundDeptPredicate_ the report/heatmap/journey use -- reported BOTH
//     ways the definition could go: strict `disposition='abandoned'` and
//     answered-but-abandoned-ON-HOLD (the carve-out population), so the
//     vetting can see which definition reconciles.
// It also classifies the window's raw entry_queue names against EVERY dept's
// inboundQueuesForDept_ union -- calls in unattributed queues are invisible
// to all dept slices and are the usual residual once definitions align (the
// Dept Config "Inbound queue aliases" column is the fix for those).
//
// READ-ONLY; never writes. Editor-run via runInboundQcdParityCheck() (the
// runDqeParityCheck convention; admin-gated so the RPC surface stays clean),
// which reads the optional INBOUND_QCD_PARITY_FROM / _TO / _DEPT Script
// Properties (defaults: last 14 days; every dept with a non-empty inbound
// queue union).

function compareInboundVsQcdAbandons_(dept, fromIso, toIso, conn) {
  const out = { dept: dept, from: fromIso, to: toIso, available: true,
                qcdQueues: [], inboundQueues: [], days: [],
                totals: { qcd: 0, inboundAbandoned: 0, inboundOnHold: 0,
                          outsideWindowAbandoned: 0, outsideWindowCalls: 0 } };
  out.qcdQueues = queuesForDept_(dept);
  out.inboundQueues = inboundQueuesForDept_(dept);

  // QCD side: per-day Abandoned over the dept's canonical queues.
  const qcdByDay = {};
  // #81: raw -- the per-call reports are exception days' phase 2, so their
  // QCD comparison stays on the same (unexcluded) basis as the calls it sits beside.
  const grid = (typeof readQcdGrid_ === 'function') ? readQcdGrid_(fromIso, toIso, { raw: true }) : null;
  if (grid && !grid.missing && !grid.empty) {
    const qSet = {};
    out.qcdQueues.forEach(function (q) { qSet[q] = true; });
    const tz = grid.ssTZ;
    for (let i = 0; i < grid.values.length; i++) {
      const r = grid.values[i];
      if (String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim() !== 'Total Calls') continue;
      if (!qSet[String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim()]) continue;
      const d = rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], tz);
      if (!d || d < fromIso || d > toIso) continue;   // sheet path returns the whole sheet
      qcdByDay[d] = (qcdByDay[d] || 0) + (Number(r[QCD_HISTORICAL_COLS.ABANDONED - 1]) || 0);
    }
  }

  // Inbound side: per-day strict abandons + answered-on-hold, dept-attributed
  // by the SAME predicate every inbound surface uses.
  //
  // WINDOW-SCOPED (2026-07). QCD's Abandoned column only counts calls inside
  // the 6:30 AM - 3:00 PM PST work window; `inbound_calls` captures around the
  // clock. Comparing them unfiltered inflated the inbound side of every row in
  // this table. `call_start` is raw PST 'HH:MM:SS' (the capture does NOT apply
  // the +2h CST shift), so it compares directly against
  // INBOUND_WORK_WINDOW_PST with no conversion. Rows with a NULL call_start
  // are PRE-EXTENSION captures that carry no time-of-day -- they are counted
  // as in-window rather than dropped, because dropping them would silently
  // shrink historical dates and read as a fixed gap. Out-of-window calls are
  // reported SEPARATELY (owner ruling: research data, never a dept metric).
  const inbByDay = {};
  const outsideByDay = {};
  const predicate = inboundDeptPredicate_(dept, out.inboundQueues);
  const inWindow = inboundWindowClause_(true);
  const sql = "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
    + 'SELECT call_date::text AS d, '
    + "count(*) FILTER (WHERE c.disposition = 'abandoned' AND " + inWindow + ') AS ab, '
    + "count(*) FILTER (WHERE c.disposition = 'answered' AND COALESCE(c.abandoned_on_hold, false) AND "
    + inWindow + ') AS hold, '
    + "count(*) FILTER (WHERE c.disposition = 'abandoned' AND NOT " + inWindow + ') AS ab_outside, '
    + 'count(*) FILTER (WHERE NOT ' + inWindow + ') AS calls_outside '
    + 'FROM inbound_calls c WHERE c.call_date BETWEEN ?::date AND ?::date' + predicate + ' AND COALESCE(c.is_internal, FALSE) = FALSE'
    + ' GROUP BY call_date) t';
  const stmt = conn.prepareStatement(sql);
  stmt.setString(1, fromIso);
  stmt.setString(2, toIso);
  const rs = stmt.executeQuery();
  const json = rs.next() ? rs.getString('j') : '[]';
  // F5: meter the bytes this read actually pulled (NeonRead.gs;
  // typeof-guarded like every other cross-file call here).
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'inbound-parity');
  rs.close(); stmt.close();
  JSON.parse(json || '[]').forEach(function (r) {
    inbByDay[String(r.d)] = { ab: Number(r.ab) || 0, hold: Number(r.hold) || 0 };
    outsideByDay[String(r.d)] = { ab: Number(r.ab_outside) || 0,
                                  calls: Number(r.calls_outside) || 0 };
  });

  const allDays = {};
  Object.keys(qcdByDay).forEach(function (d) { allDays[d] = true; });
  Object.keys(inbByDay).forEach(function (d) { allDays[d] = true; });
  Object.keys(allDays).sort().forEach(function (d) {
    const q = qcdByDay[d] || 0;
    const b = inbByDay[d] || { ab: 0, hold: 0 };
    const o = outsideByDay[d] || { ab: 0, calls: 0 };
    out.days.push({ date: d, qcdAbandoned: q, inboundAbandoned: b.ab,
                    inboundOnHold: b.hold, diff: b.ab - q, diffWithHold: (b.ab + b.hold) - q,
                    outsideWindowAbandoned: o.ab, outsideWindowCalls: o.calls });
    out.totals.qcd += q;
    out.totals.inboundAbandoned += b.ab;
    out.totals.inboundOnHold += b.hold;
    out.totals.outsideWindowAbandoned += o.ab;
    out.totals.outsideWindowCalls += o.calls;
  });
  return out;
}

/**
 * Editor-run wrapper (admin-gated). Logs a per-dept, per-day reconciliation
 * table + the window's UNATTRIBUTED raw entry-queues, and returns the full
 * object. Optional Script Properties: INBOUND_QCD_PARITY_FROM / _TO
 * (YYYY-MM-DD; default last 14 days ending yesterday) and
 * INBOUND_QCD_PARITY_DEPT (default: every dept with a non-empty inbound
 * queue union).
 */
function runInboundQcdParityCheck() {
  assertAdmin_();
  const props = PropertiesService.getScriptProperties();
  const now = new Date();
  const iso = function (d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); };
  const defTo = iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12));
  const defFrom = iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 14, 12));
  const fromIso = String(props.getProperty('INBOUND_QCD_PARITY_FROM') || defFrom);
  const toIso   = String(props.getProperty('INBOUND_QCD_PARITY_TO')   || defTo);
  const onlyDept = String(props.getProperty('INBOUND_QCD_PARITY_DEPT') || '').trim();

  const conn = getDashboardNeonConn_();
  if (!conn) { Logger.log('Inbound/QCD parity: Neon unreachable (NEON_* props set?).'); return { available: false }; }
  try {
    const depts = onlyDept ? [onlyDept]
      : getAllDepartments_().filter(function (d) { return inboundQueuesForDept_(d).length > 0; });
    const results = [];
    depts.forEach(function (dept) {
      const r = compareInboundVsQcdAbandons_(dept, fromIso, toIso, conn);
      results.push(r);
      Logger.log('=== %s  %s..%s  (QCD queues: %s | inbound union: %s)', dept, fromIso, toIso,
        r.qcdQueues.join(', ') || '(none)', r.inboundQueues.join(', ') || '(none)');
      r.days.forEach(function (day) {
        Logger.log('  %s  qcd=%s  inbound=%s (+%s on-hold)  diff=%s  diffWithHold=%s'
          + '   [outside window: %s abandoned of %s calls]',
          day.date, day.qcdAbandoned, day.inboundAbandoned, day.inboundOnHold, day.diff, day.diffWithHold,
          day.outsideWindowAbandoned, day.outsideWindowCalls);
      });
      Logger.log('  TOTALS qcd=%s inbound=%s onHold=%s diff=%s diffWithHold=%s',
        r.totals.qcd, r.totals.inboundAbandoned, r.totals.inboundOnHold,
        r.totals.inboundAbandoned - r.totals.qcd,
        (r.totals.inboundAbandoned + r.totals.inboundOnHold) - r.totals.qcd);
      Logger.log('  OUTSIDE WORK WINDOW (%s-%s PST, %s for the CSR family; research only -- NOT a dept metric, '
        + 'and NOT part of the diff above): %s abandoned of %s calls',
        INBOUND_WORK_WINDOW_PST.start, INBOUND_WORK_WINDOW_PST.end, INBOUND_WORK_WINDOW_PST.earlyStart,
        r.totals.outsideWindowAbandoned, r.totals.outsideWindowCalls);
    });

    // Unattributed raw entry-queues in the window: invisible to EVERY dept's
    // inbound slice -- the usual residual. (Dept Config "Inbound queue
    // aliases" is the no-redeploy fix.)
    // GCA-4: matched the way the report attributes -- case-insensitively
    // (inboundDeptPredicate_ lower-cases both sides, B-4). An exact-case lookup
    // listed a queue as unattributed that the report does attribute.
    const attributed = {};
    const qKey = function (q) { return String(q == null ? '' : q).trim().toLowerCase(); };
    getAllDepartments_().forEach(function (d) {
      inboundQueuesForDept_(d).forEach(function (q) { attributed[qKey(q)] = true; });
    });
    const uq = [];
    let entryQueueCalls = 0;
    const uStmt = conn.prepareStatement(
      "SELECT COALESCE(json_agg(t ORDER BY t.n DESC), '[]')::text AS j FROM ("
      + "SELECT entry_queue AS q, count(*) AS n FROM inbound_calls "
      + "WHERE call_date BETWEEN ?::date AND ?::date AND COALESCE(is_internal, FALSE) = FALSE AND COALESCE(entry_queue, '') <> '' "
      + 'GROUP BY entry_queue) t');
    uStmt.setString(1, fromIso);
    uStmt.setString(2, toIso);
    const uRs = uStmt.executeQuery();
    const uJson = uRs.next() ? uRs.getString('j') : '[]';
    uRs.close(); uStmt.close();
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(uJson ? uJson.length : 0, 'inbound-audit');   // OD-3
    JSON.parse(uJson || '[]').forEach(function (r) {
      entryQueueCalls += Number(r.n) || 0;
      if (!attributed[qKey(r.q)]) uq.push({ queue: String(r.q), calls: Number(r.n) || 0 });
    });
    // GCA-4: a window with NO inbound call on any queue checked nothing. It
    // used to print the clean line and clear the tool's parameters.
    const inconclusive = entryQueueCalls === 0;
    if (inconclusive) {
      Logger.log('INCONCLUSIVE: no inbound call with an entry queue in ' + fromIso + '..' + toIso
        + ' -- nothing was checked. Widen INBOUND_QCD_PARITY_FROM/_TO (or check the capture ran); '
        + 'never release the Inbound report on this.');
    } else if (uq.length) {
      Logger.log('UNATTRIBUTED raw entry-queues in window (belong to NO dept\'s inbound union -- '
        + 'add to Dept Config "Inbound queue aliases"): '
        + uq.map(function (u) { return u.queue + ' (' + u.calls + ')'; }).join(', '));
    } else {
      Logger.log('All raw entry-queues in the window attribute to a dept. ✓');
    }

    // Batch 5: the NO-ENTRY-QUEUE bucket -- the population this tool was
    // structurally BLIND to. The unattributed scan above filters
    // `COALESCE(entry_queue,'') <> ''`, so a call whose queue name the capture
    // never RECOGNIZED (entry_queue NULL) had no row to report; the same filter
    // hides it from the Dept Config "Discovered inbound queues" panel. Those
    // calls count in the ADMIN company view but attribute to NO dept, so they
    // are a mechanical contributor to any "company total ≠ sum of depts" gap --
    // which is the shape of the parked QCD-vs-inbound discrepancy this whole
    // check exists to settle. Split by abandon_stage because that is the
    // discriminator (Operator State #38): 'direct' = a DID call with no queue
    // (legitimate), 'ivr' = either a genuine auto-attendant give-up
    // (legitimate) OR an unrecognized queue (the F1 bug class).
    var noQueue = [];
    var noQueueFailed = false;   // GCA-4
    try {
      var nqStmt = conn.prepareStatement(
        "SELECT COALESCE(json_agg(t ORDER BY t.n DESC), '[]')::text AS j FROM ("
        + "SELECT COALESCE(disposition,'(null)') AS disposition, "
        + "COALESCE(abandon_stage,'(n/a)') AS stage, count(*) AS n "
        + 'FROM inbound_calls '
        + "WHERE call_date BETWEEN ?::date AND ?::date AND COALESCE(is_internal, FALSE) = FALSE AND COALESCE(entry_queue, '') = '' "
        + 'GROUP BY 1, 2) t');
      nqStmt.setString(1, fromIso);
      nqStmt.setString(2, toIso);
      var nqRs = nqStmt.executeQuery();
      var nqJson = nqRs.next() ? nqRs.getString('j') : '[]';
      nqRs.close(); nqStmt.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(nqJson ? nqJson.length : 0, 'inbound-audit');   // OD-3
      JSON.parse(nqJson || '[]').forEach(function (r) {
        noQueue.push({ disposition: String(r.disposition), stage: String(r.stage),
                       calls: Number(r.n) || 0 });
      });
    } catch (e) {
      noQueueFailed = true;
      Logger.log('no-entry_queue probe FAILED -- that bucket was NOT checked this run: %s', (e && e.message) || e);
    }
    if (noQueueFailed) {
      // GCA-4: no clean line over a probe that did not run.
    } else if (noQueue.length) {
      var nqTotal = noQueue.reduce(function (a, r) { return a + r.calls; }, 0);
      Logger.log('NO entry_queue (attributable to NO dept; counts in the company view only) -- '
        + nqTotal + ' call(s):');
      noQueue.forEach(function (r) {
        Logger.log('   disposition=%s stage=%s -> %s', r.disposition, r.stage, r.calls);
      });
      Logger.log('   READ THIS CAREFULLY: an abandoned+ivr count here is NOT automatically a '
        + 'bug -- it unions genuine auto-attendant give-ups with unrecognized-queue misses. '
        + 'Run the Operator State #38 journey leg-name histogram to split them, and check the '
        + 'names against DQE_EXCLUDED_AGENTS (cdr-import/buildDQEHistoricalData.js). Since '
        + 'F1b, brand-prefixed queues (UDC_/UUC_A_Q_*) DO attribute, so a re-import of dates '
        + 'inside the ~14-day Call_Legs window shrinks this bucket -- pre-F1b rows keep '
        + 'entry_queue NULL until re-imported.');
    } else {
      Logger.log('Every inbound call in the window carries an entry_queue. ✓');
    }

    // Self-cleaning tool params: an all-attributed run is this tool's CLEAN
    // terminus (the documented loop is "run → populate aliases → re-run
    // clean"), so the window/dept props clear. An unattributed residue keeps
    // them so the re-run compares the SAME window. The noEntryQueue bucket is
    // informational (Operator State #38 owns its diagnosis) and does not
    // block the clear.
    // GCA-4: an empty window or a probe that failed is not a clean terminus.
    if (!uq.length && !inconclusive && !noQueueFailed && typeof clearToolParamsAfterCleanRun_ === 'function') {
      clearToolParamsAfterCleanRun_(
        ['INBOUND_QCD_PARITY_FROM', 'INBOUND_QCD_PARITY_TO', 'INBOUND_QCD_PARITY_DEPT'],
        'runInboundQcdParityCheck');
    }
    return { available: true, from: fromIso, to: toIso, depts: results,
             unattributed: uq, noEntryQueue: noQueue,
             inconclusive: inconclusive, noEntryQueueFailed: noQueueFailed };
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

// ---------------------------------------------------------------------------
// Temporal abandon heatmap (day-of-week x half-hour-slot), sourced from
// inbound_calls. Powers the heatmap panel in BOTH the Inbound report and the
// QCD report (a "when are callers abandoning / when are we short-staffed"
// companion view). Same auth + dept-scoping as getInboundReport
// (inboundResolveRequest_ + inboundDeptPredicate_), so a manager only ever
// sees their own dept's slice.
//
// TZ: inbound_calls.call_start is stored as raw 'HH:MM:SS' in the CDR's native
// PST (the inbound capture does NOT apply the +2h PST->CST shift the DQE slot
// pipeline does -- icIsoTime_ in cdr-import preserves the raw wall-clock). We
// shift +INBOUND_HEATMAP_CST_SHIFT_HOURS here so the slot axis matches the
// dashboard's 8 AM-5 PM CST work-window convention (INV-18). If a live
// spot-check shows the columns are off, this single constant is the knob.
// Pre-extension rows (null/empty call_start) carry no time-of-day and are
// excluded (documented gap -- they predate the journey extension).
// v3: bumped with the B-4 inbound bump (shares inboundDeptPredicate_).
// v4: bumped with PCR-1/PCR-2 (the same predicate now rolls in children).
// v5: EXC-3 (#81 phase 3) -- the grid leaves out the scope's exception days.
const INBOUND_HEATMAP_CACHE_KEY_PREFIX = 'inboundHeatmap:v5';
const INBOUND_HEATMAP_CST_SHIFT_HOURS = 2;    // PST(stored) -> CST(dashboard)
const INBOUND_HEATMAP_WINDOW_START_HOUR = 8;  // 8 AM CST (matches INV-18)
const INBOUND_HEATMAP_WINDOW_END_HOUR   = 17; // 5 PM CST (exclusive)
const INBOUND_HEATMAP_SLOT_MINUTES      = 60; // hourly buckets (9 slots, 8a-4p) -- readable as a grid

function getInboundHeatmap(req) {
  const scope = inboundResolveRequest_(req);   // auth + dept scoping (throws on bad access)

  const cache = CacheService.getScriptCache();
  const cacheKey = INBOUND_HEATMAP_CACHE_KEY_PREFIX + ':' + (scope.dept || '__all__')
                 + ':' + scope.from + ':' + scope.to + ':' + ((typeof reportFreshnessTag_ === 'function') ? reportFreshnessTag_() : 'na');   // B2
  const cached = cache.get(cacheKey);
  if (cached) {
    try { const p = JSON.parse(cached); p.meta.cacheHit = true; return p; }
    catch (e) { /* recompute */ }
  }

  const out = emptyInboundHeatmap_(scope);
  const excHeat = inboundExcNote_(scope);   // EXC-3 (#81; absent when none)
  if (excHeat) out.meta.exceptionDays = excHeat;
  // Dept view with no mapped queues: nothing attributes -> "unmapped" hint,
  // mirroring getInboundReport / QCD.
  if (!scope.companyView && scope.deptQueues.length === 0) {
    out.meta.unmapped = true;
    return out;
  }

  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return inboundHeatmapSheetFallback_(scope, out);

    const deptPred = inboundDeptPredicate_(scope.dept, scope.deptQueues);
    // EXC-3 (#81): this scope's exception days leave the grid (one outage day
    // otherwise paints a whole weekday column) -- the sheet twin does the same.
    const dr = "c.call_date BETWEEN '" + scope.from + "'::date AND '" + scope.to + "'::date"
      + inboundExcSql_(scope.from, scope.to, scope.dept || null) + deptPred + ' AND COALESCE(c.is_internal, FALSE) = FALSE';
    // CST seconds-since-midnight for the shifted start time; bucket into
    // hourly slots (INBOUND_HEATMAP_SLOT_MINUTES=60) indexed from the 8 AM CST window start.
    const cstSecs = "(EXTRACT(EPOCH FROM ((c.call_start)::time + interval '"
      + INBOUND_HEATMAP_CST_SHIFT_HOURS + " hours')))";
    const winStartSecs = INBOUND_HEATMAP_WINDOW_START_HOUR * 3600;
    const winEndSecs   = INBOUND_HEATMAP_WINDOW_END_HOUR * 3600;
    const slotSecs     = INBOUND_HEATMAP_SLOT_MINUTES * 60;
    const sql =
      "SELECT COALESCE(json_agg(t), '[]')::text AS j, "
        + "(SELECT MAX(call_date)::text FROM inbound_calls) AS thr FROM (" +   // RC-4
        "SELECT EXTRACT(ISODOW FROM c.call_date)::int AS dow, " +
          "floor((" + cstSecs + " - " + winStartSecs + ") / " + slotSecs + ")::int AS slot, " +
          "count(*) AS calls, " +
          "count(*) FILTER (WHERE c.disposition='abandoned') AS abandoned " +
        "FROM inbound_calls c " +
        "WHERE " + dr + " " +
          // Guard malformed/empty call_start (pre-extension rows are null).
          "AND c.call_start ~ '^[0-9]{1,2}:[0-9]{2}:[0-9]{2}$' " +
          "AND " + cstSecs + " >= " + winStartSecs + " AND " + cstSecs + " < " + winEndSecs + " " +
          "AND EXTRACT(ISODOW FROM c.call_date) BETWEEN 1 AND 5 " +
        "GROUP BY 1, 2" +
      ") t";

    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const hasRow = rs.next();
    const json = hasRow ? rs.getString('j') : null;
    let thr = null;
    if (hasRow) { try { thr = rs.getString('thr'); } catch (eT) { thr = null; } }   // RC-4
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'heatmap');
    rs.close(); stmt.close();
    if (json == null) return inboundHeatmapSheetFallback_(scope, out, (typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('heatmap', null) : null);

    const arr = JSON.parse(json);
    out.cells = Array.isArray(arr) ? arr.map(function (c) {
      return { dow: Number(c.dow) || 0, slot: Number(c.slot) || 0,
               calls: Number(c.calls) || 0, abandoned: Number(c.abandoned) || 0 };
    }) : [];
    out.meta.rows = out.cells.reduce(function (s, c) { return s + c.calls; }, 0);
    out.meta.dataThrough = thr || null;   // RC-4
    try { cache.put(cacheKey, JSON.stringify(out), inboundCacheTtlFor_(thr, scope.to)); }
    catch (ce) { /* harmless */ }
    return out;
  } catch (e) {
    Logger.log('getInboundHeatmap failed (best-effort): ' + (e && e.message ? e.message : e));
    return inboundHeatmapSheetFallback_(scope, out, (conn && typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('heatmap', e) : null);   // SIG-8
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

function emptyInboundHeatmap_(scope) {
  return {
    meta: {
      from: scope.from, to: scope.to, available: true,
      department: scope.dept || null,
      companyView: scope.companyView,
      unmapped: false,
      // Axis metadata so the client never hardcodes the window/granularity.
      windowStartHour: INBOUND_HEATMAP_WINDOW_START_HOUR,
      windowEndHour: INBOUND_HEATMAP_WINDOW_END_HOUR,
      slotMinutes: INBOUND_HEATMAP_SLOT_MINUTES,
      tzLabel: 'CST',
      rows: 0, generatedAt: new Date().toISOString(),
    },
    cells: [],
  };
}

// ── Heatmap SHEET FALLBACK (Neon-outage degradation) ─────────────────────────
// When the Neon read fails (usage-ceiling outage, free-tier suspend,
// unconfigured), the heatmap degrades to the 'Inbound Calls' export tab
// (cdr-report/inboundCallsExport.js -- the fallback COPY of Neon
// inbound_calls; cols 16-17, Call Start / Is Internal, exist for exactly this
// reader and are read BY POSITION). The bucketing MIRRORS getInboundHeatmap's
// SQL -- same INBOUND_HEATMAP_* constants, same call_start regex guard, same
// weekday filter, same COALESCE(is_internal,FALSE)=FALSE exclusion, and the
// same two-arm dept attribution as inboundDeptPredicate_ (ihRowInDept_ below;
// tests/unit/heatmap-fallback.test.js pins the mirror with boundary
// fixtures). Honest limits: the tab only holds dates exported BEFORE the
// outage (meta.fallbackThrough discloses the ceiling), and the cell drill
// stays Neon-only (its "↳ path" journey is irreducibly Neon), so the client
// renders fallback cells non-drillable. Fallback payloads are NEVER cached --
// a recovered Neon must not be masked for the TTL (the unavailable-uncached
// rule extended to degraded payloads). A pre-extension tab (15 cols) or a
// missing tab keeps the old behavior (available=false -> panel hides).

var INBOUND_HEATMAP_FALLBACK_TAIL_ROWS_ = 4000;   // initial tail window (F-20 discipline)

/**
 * JS mirror of inboundDeptPredicate_'s two-arm attribution for one export-tab
 * row (display values). Arm 1: an answered call abandoned ON HOLD attributes
 * by final_dept against the dept's Final Dept Labels. Arm 2: everything else
 * -- plus an on-hold call whose label is in NO dept's list (the union
 * fallback) -- attributes by entry_queue against the dept's inbound queue
 * union. Row positions: 6=Disposition, 8=Abandoned On Hold, 11=Entry Queue,
 * 13=Final Dept (1-based).
 */
function ihRowInDept_(row, qSet, labels, allLabels) {
  var disposition = String(row[5] == null ? '' : row[5]).trim().toLowerCase();
  var onHold = String(row[7] == null ? '' : row[7]).trim().toUpperCase() === 'TRUE';
  var isOHA = disposition === 'answered' && onHold;
  var fd = String(row[12] == null ? '' : row[12]).trim().toLowerCase();
  var eq = String(row[10] == null ? '' : row[10]).trim().toLowerCase();
  // F61: the SQL predicate's twin -- an empty union turns the label arm OFF
  // (entry queue only), so one on-hold call never lands in two depts.
  var labelMatch = isOHA && allLabels.length > 0 && labels.indexOf(fd) !== -1;
  var unmappedLabel = allLabels.length ? allLabels.indexOf(fd) === -1 : true;
  var entryMatch = (!isOHA || unmappedLabel) && qSet[eq] === true;
  return labelMatch || entryMatch;
}

/**
 * Reads the export tab's rows for [scope.from, scope.to] and buckets them
 * into heatmap cells. Returns { cells, through } or null when the tab is
 * missing / empty / pre-extension (no Call Start column). The col-A date
 * read is a widening TAIL scan -- the tab is date-sorted ascending, so a
 * recent window costs O(recent), never a whole-column scan of a years-deep
 * tab (the F9 class).
 */
function ihSheetHeatmapCells_(scope) {
  var ss = openSpreadsheet_();
  var sheet = ss.getSheetByName('Inbound Calls');
  if (!sheet) return null;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  if (sheet.getMaxColumns() < 17 || sheet.getLastColumn() < 17) return null;

  var win = INBOUND_HEATMAP_FALLBACK_TAIL_ROWS_;
  var startRow, dates;
  for (;;) {
    startRow = Math.max(2, lastRow - win + 1);
    dates = sheet.getRange(startRow, 1, lastRow - startRow + 1, 1).getDisplayValues();
    var oldest = ncCellDateIso_(dates[0][0]);
    if (startRow === 2 || (oldest && oldest < scope.from)) break;
    win *= 4;
  }
  var first = -1, last = -1, through = null;
  for (var i = 0; i < dates.length; i++) {
    var d = ncCellDateIso_(dates[i][0]);
    if (!d) continue;
    if (through === null || d > through) through = d;
    if (d >= scope.from && d <= scope.to) { if (first < 0) first = i; last = i; }
  }
  if (first < 0) return { cells: [], through: through };
  var grid = sheet.getRange(startRow + first, 1, last - first + 1, 17).getDisplayValues();

  var deptFilter = !!scope.dept;
  var qSet = {};
  (scope.deptQueues || []).forEach(function (q) {
    qSet[String(q).trim().toLowerCase()] = true;
  });
  // Same guarded accessors (and the same defaults) as inboundDeptPredicate_;
  // lowercasing is idempotent on the accessors' already-lowercase output.
  var labels = deptFilter ? inboundDeptFinalLabels_(scope.dept) : [];   // PCR-2: the predicate's own list
  var allLabels = ((typeof getAllFinalDeptLabels_ === 'function')
    ? getAllFinalDeptLabels_() : [])
    .map(function (l) { return String(l).trim().toLowerCase(); });

  var winStartSecs = INBOUND_HEATMAP_WINDOW_START_HOUR * 3600;
  var winEndSecs   = INBOUND_HEATMAP_WINDOW_END_HOUR * 3600;
  var slotSecs     = INBOUND_HEATMAP_SLOT_MINUTES * 60;
  var shiftSecs    = INBOUND_HEATMAP_CST_SHIFT_HOURS * 3600;
  var cellMap = {};
  var excOn = typeof exceptionDayFor_ === 'function';   // EXC-3: the SQL's inboundExcSql_ clause
  for (var r = 0; r < grid.length; r++) {
    var row = grid[r];
    var iso = ncCellDateIso_(row[0]);
    if (!iso || iso < scope.from || iso > scope.to) continue;
    if (excOn && exceptionDayFor_(iso, scope.dept || null)) continue;
    if (String(row[16] == null ? '' : row[16]).trim().toUpperCase() === 'TRUE') continue;
    var cs = String(row[15] == null ? '' : row[15]).trim();
    if (!/^[0-9]{1,2}:[0-9]{2}:[0-9]{2}$/.test(cs)) continue;
    // ISODOW from the ISO date (UTC parse -- date-only strings are TZ-free).
    var wd = new Date(iso + 'T00:00:00Z').getUTCDay();
    var dow = wd === 0 ? 7 : wd;
    if (dow > 5) continue;
    var p = cs.split(':');
    // % 86400 mirrors Postgres ::time + interval wrapping past midnight.
    var secs = (((+p[0]) * 3600 + (+p[1]) * 60 + (+p[2])) + shiftSecs) % 86400;
    if (secs < winStartSecs || secs >= winEndSecs) continue;
    if (deptFilter && !ihRowInDept_(row, qSet, labels, allLabels)) continue;
    var slot = Math.floor((secs - winStartSecs) / slotSecs);
    var key = dow + ':' + slot;
    var c = cellMap[key] || (cellMap[key] = { dow: dow, slot: slot, calls: 0, abandoned: 0 });
    c.calls++;
    if (String(row[5] == null ? '' : row[5]).trim().toLowerCase() === 'abandoned') c.abandoned++;
  }
  var cells = Object.keys(cellMap).map(function (k) { return cellMap[k]; });
  return { cells: cells, through: through };
}

/**
 * Fills `out` from the sheet fallback (best-effort). On any failure --
 * including a missing/pre-extension tab -- degrades to the pre-fallback
 * behavior (available=false, panel hides). Never caches (see the block
 * comment above).
 */
function inboundHeatmapSheetFallback_(scope, out, why) {
  try {
    var res = ihSheetHeatmapCells_(scope);
    if (!res) { out.meta.available = false; return out; }
    out.cells = res.cells;
    out.meta.rows = res.cells.reduce(function (s, c) { return s + c.calls; }, 0);
    out.meta.fallbackSource = 'sheet';
    out.meta.fallbackThrough = res.through || null;
    if (why) out.meta.fallbackReason = why;   // SIG-8
    return out;
  } catch (e) {
    Logger.log('inboundHeatmapSheetFallback_ failed (best-effort): '
               + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  }
}

// ---------------------------------------------------------------------------
// Heatmap cell drill: the individual ABANDONED calls behind one heatmap cell
// (weekday x hour-slot), so "there's a Tuesday-morning problem" can drill to
// "here are the Tuesday-morning calls". Same auth + dept scoping as the
// heatmap itself (inboundResolveRequest_ -- which carries the admin-only
// vetting gate -- + inboundDeptPredicate_), the same TZ shift / window /
// slot math, and the same disposition='abandoned' definition as the cell's
// `abandoned` count, so the list reconciles with the cell to the call.
// Newest-first, capped at INBOUND_HEATMAP_CELL_MAX rows (meta.truncated).
// NOT cached (per-cell, cheap, and an unavailable payload must not pin --
// the getCallJourney pattern). Response carries NO caller identity (no
// hash/number); each row's (call_date, call_id) keys the existing
// getCallJourney "↳ path" drill.
const INBOUND_HEATMAP_CELL_MAX = 200;

function getInboundHeatmapCell(req) {
  const scope = inboundResolveRequest_(req);   // auth + dept scoping (throws on bad access)
  // R16h: `dow`/`slot` are OPTIONAL. Given (together) they select one heatmap
  // CELL, as before. Omitted (both) they select the whole from..to RANGE --
  // which is how the Insights Daily-breakdown day drill asks for "every
  // abandoned call on this date" (it passes from = to = the clicked day).
  // Everything else is unchanged and deliberately SHARED: same auth gate,
  // same dept predicate, same internal-call exclusion, same CST shift, same
  // 8 AM-5 PM heatmap band, same cap, same row shape -- so the two callers
  // can never disagree about what counts as an abandon.
  const hasDow  = !!(req && req.dow  != null && req.dow  !== '');
  const hasSlot = !!(req && req.slot != null && req.slot !== '');
  if (hasDow !== hasSlot) throw new Error('dow and slot must be given together (omit both for the whole range).');
  return inboundAbandonList_(scope, hasDow ? { dow: req.dow, slot: req.slot } : null);
}

/**
 * R16i: the abandoned-call list, SHARED by every caller that shows one.
 * `scope` is the resolved {from,to,dept,companyView,deptQueues} shape --
 * whichever public function produced it owns the AUTH decision; this helper
 * owns the DEFINITION (what counts as an abandon, which hours, which dept,
 * how many rows). Keeping those two concerns in different places is the
 * point: `getInboundHeatmapCell` carries the Inbound report's admin-only
 * vetting gate, `getDeptDayAbandons` carries the ordinary per-dept report
 * gate, and neither can drift from the other on what the data MEANS.
 *
 * `bucket` = {dow, slot} narrows to one heatmap cell; null answers for the
 * whole from..to range.
 */
function inboundAbandonList_(scope, bucket) {
  const cellScope = !!bucket;
  const dow  = cellScope ? Math.floor(Number(bucket.dow))  : null;
  const slot = cellScope ? Math.floor(Number(bucket.slot)) : null;
  const slotCount = Math.max(1, Math.round(
    (INBOUND_HEATMAP_WINDOW_END_HOUR - INBOUND_HEATMAP_WINDOW_START_HOUR)
    * 60 / INBOUND_HEATMAP_SLOT_MINUTES));
  if (cellScope) {
    if (!(dow >= 1 && dow <= 5)) throw new Error('dow must be 1-5 (Mon-Fri).');
    if (!(slot >= 0 && slot < slotCount)) throw new Error('slot must be 0-' + (slotCount - 1) + '.');
  }

  const out = {
    meta: {
      from: scope.from, to: scope.to, available: true,
      department: scope.dept || null, companyView: scope.companyView,
      unmapped: false, dow: dow, slot: slot, truncated: false,
      // 'cell' = one weekday x hour bucket; 'range' = every abandon in
      // from..to (still inside the heatmap's own hour band).
      scope: cellScope ? 'cell' : 'range',
      windowStartHour: INBOUND_HEATMAP_WINDOW_START_HOUR,
      slotMinutes: INBOUND_HEATMAP_SLOT_MINUTES, tzLabel: 'CST',
    },
    calls: [],
  };
  if (!scope.companyView && scope.deptQueues.length === 0) {
    out.meta.unmapped = true;
    return out;
  }

  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) { out.meta.available = false; return out; }

    const deptPred = inboundDeptPredicate_(scope.dept, scope.deptQueues);
    // EXC-3 (#81): a CELL's list leaves out the days its count left out. A
    // RANGE request (one clicked day) lists what happened, so it keeps them.
    const dr = "c.call_date BETWEEN '" + scope.from + "'::date AND '" + scope.to + "'::date"
      + (cellScope ? inboundExcSql_(scope.from, scope.to, scope.dept || null) : '')
      + deptPred + ' AND COALESCE(c.is_internal, FALSE) = FALSE';
    // Identical shift + bucket expressions to getInboundHeatmap so the cell
    // and its drill can never disagree on which calls a bucket holds.
    const cstStart = "((c.call_start)::time + interval '"
      + INBOUND_HEATMAP_CST_SHIFT_HOURS + " hours')";
    const cstSecs = '(EXTRACT(EPOCH FROM ' + cstStart + '))';
    const winStartSecs = INBOUND_HEATMAP_WINDOW_START_HOUR * 3600;
    const winEndSecs   = INBOUND_HEATMAP_WINDOW_END_HOUR * 3600;
    const slotSecs     = INBOUND_HEATMAP_SLOT_MINUTES * 60;
    const sql =
      "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM (" +
        'SELECT c.call_date::text AS call_date, c.call_id, ' +
          'to_char(' + cstStart + ", 'HH24:MI:SS') AS cst_start, " +
          'c.entry_queue, c.final_queue, c.abandon_stage, c.abandoned_on_hold, ' +
          'c.wait_seconds, c.hold_seconds ' +
        'FROM inbound_calls c ' +
        'WHERE ' + dr + ' ' +
          "AND c.disposition='abandoned' " +
          "AND c.call_start ~ '^[0-9]{1,2}:[0-9]{2}:[0-9]{2}$' " +
          'AND ' + cstSecs + ' >= ' + winStartSecs + ' AND ' + cstSecs + ' < ' + winEndSecs + ' ' +
          // R16h: the bucket clauses apply to CELL scope only; a range-scope
          // request keeps every in-band abandon across from..to.
          (cellScope
            ? ('AND EXTRACT(ISODOW FROM c.call_date) = ' + dow + ' ' +
               'AND floor((' + cstSecs + ' - ' + winStartSecs + ') / ' + slotSecs + ')::int = ' + slot + ' ')
            : '') +
        'ORDER BY c.call_date DESC, cst_start DESC ' +
        'LIMIT ' + (INBOUND_HEATMAP_CELL_MAX + 1) +
      ') t';

    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : null;
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'inbound-drill');
    rs.close(); stmt.close();
    if (json == null) { out.meta.available = false; return out; }

    let arr = JSON.parse(json);
    if (!Array.isArray(arr)) arr = [];
    if (arr.length > INBOUND_HEATMAP_CELL_MAX) {
      out.meta.truncated = true;
      arr = arr.slice(0, INBOUND_HEATMAP_CELL_MAX);
    }
    out.calls = arr.map(function (c) {
      return {
        callDate: String(c.call_date || ''),
        callId: String(c.call_id || ''),
        cstStart: String(c.cst_start || ''),
        entryQueue: c.entry_queue || null,
        finalQueue: c.final_queue || null,
        abandonStage: c.abandon_stage || null,
        abandonedOnHold: !!c.abandoned_on_hold,
        waitSeconds: c.wait_seconds == null ? null : Number(c.wait_seconds),
        holdSeconds: c.hold_seconds == null ? null : Number(c.hold_seconds),
      };
    });
    return out;
  } catch (e) {
    Logger.log('inboundAbandonList_ failed (best-effort): ' + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

/**
 * R16i: ONE DEPARTMENT'S ABANDONED CALLS FOR ONE DAY -- the narrow slice of
 * inbound data a MANAGER can reach, so the Insights Daily-breakdown day drill
 * shows wait times to the people who run the queue.
 *
 * Why this exists instead of relaxing `inboundResolveRequest_`: that gate is
 * a VETTING hold on the full Inbound report (its aggregate abandon counts sit
 * ~4x from QCD's -- different definitions, both correct -- and shipping those
 * side by side without explanation is the thing being avoided). This endpoint
 * deliberately cannot serve that report:
 *   - ONE DATE, never a range (no trend, no month, no window totals);
 *   - ONE DEPARTMENT, always required and always access-checked -- no company
 *     view, so no cross-dept comparison;
 *   - the call LIST only -- no insurer / dial-in / journey-length breakdowns,
 *     no KPI block, no prior-window deltas;
 *   - the same 8 AM-5 PM band, abandon definition and 200-row cap as the
 *     heatmap drill, via the shared `inboundAbandonList_`.
 * What a manager gains over what they already have (their Missed report
 * already lists their dept's abandoned ring times + parent ids) is the
 * caller-side facts: wait/hold seconds, entry->final queue, abandon stage.
 *
 * `meta.reconcileNote` travels WITH the payload, not as client decoration:
 * this list renders directly beneath a QCD-sourced daily row, and the
 * standing ruling is that the two abandon figures must never appear side by
 * side without saying why they differ. A caller that drops the note is
 * showing an unexplained contradiction.
 */
function getDeptDayAbandons(req) {
  req = req || {};
  const user = resolveUser_(Session.getActiveUser().getEmail());
  assertManagerOrAdmin_(user);   // AC-3: allowlist, never a bare role-none check
  // FO-261-9 (#81): an admin's include ask, before any cache key (the freshness tag carries it).
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  const date = String(req.date || '').trim();
  if (!isIsoDate_(date)) throw new Error('date must be YYYY-MM-DD.');

  // Dept is REQUIRED (no company view) and gated by the shared per-dept
  // report check -- the same one the 8 report endpoints use, which honors
  // single-dept pinning, multi-dept managers, the ALL sentinel and sub-queue
  // widening without this function re-deciding any of it.
  let dept = String(req.department || '').trim();
  if (!dept) {
    const mine = (user.departments && user.departments.length)
      ? user.departments : (user.department ? [user.department] : []);
    dept = mine[0] || '';
  }
  if (!dept) throw new Error('Department is required.');
  assertDeptAccess_(user, dept);

  const scope = {
    from: date, to: date, dept: dept, companyView: false,
    deptQueues: inboundQueuesForDept_(dept),
  };
  const out = inboundAbandonList_(scope, null);
  out.meta.scope = 'day';
  out.meta.reconcileNote = 'Counts callers who hung up before reaching an agent. '
    + 'The Queue-health “Abandoned” figure counts only callers who waited past its '
    + 'threshold, so the two numbers differ — often several-fold. Both are correct; '
    + 'they answer different questions.';
  logReportUsage_('deptDayAbandons', dept, user, false);
  return out;
}
