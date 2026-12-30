/**
 * System Health page (admin-only) — one glance instead of the 27-item
 * Operator State Checklist.
 *
 * Aggregates the operational signals that already exist as scattered
 * helpers/properties into a single `getSystemHealth()` payload, rendered by
 * the `#health-modal` (route `#/admin/health`). PURELY a read/assembly
 * surface: it computes nothing new, writes nothing, and every section is
 * individually best-effort (a failing probe renders as its own warn row —
 * "the health page is down" must never be the failure mode).
 *
 * Row shape: { key, section, label, status: 'ok'|'warn'|'muted', value, hint }
 *   ok    = green, healthy / configured / installed
 *   warn  = amber, needs attention (the hint says what to do)
 *   muted = informational / intentionally off / not applicable
 *
 * Sections: pipeline (DQE freshness), neon (flags + read-back + mirror
 * health), triggers (which optional trigger-driven services are installed
 * and their last outcomes), config (Script Properties presence), sheets
 * (the setup()-managed tabs). Trigger presence covers THIS project only —
 * cdr-import / cdr-report triggers and Script Properties are per-project
 * and unreadable from here (their rows say so rather than guessing).
 */

// How many Pipeline Health rows the "Recent pipeline step failures" classifier
// reads. MUST stay at least as wide as the Overview banner's
// OVERVIEW_PIPELINE_FRESHNESS_SCAN_ROWS (CompanyOverview.gs) -- this row is the
// page CLAUDE.md calls the single trustworthy pipeline signal, so its window
// must not be the narrower of the two.
//
// LM1 taught this at 40 rows on the Overview banner: a deferred-mirror retry
// storm evicted the DQE row and the banner false-WARNED, so it was widened to
// 250. This classifier was left at 80, where the same eviction produces the
// OPPOSITE and worse outcome -- a step whose failure has scrolled out of the
// window disappears from latestByStep entirely and the row renders `ok`, a
// false ALL-CLEAR on the surface an admin consults to decide whether anything
// is broken. Arithmetic: in deferred mode each drain writes up to 5 rows per
// queued date every 15 min, so 3 queued dates is ~15 rows/run and 80 rows is
// barely an hour of history. Do NOT shrink this.
var HEALTH_PIPELINE_SCAN_ROWS = 250;

// O-3 / I-8 / C2-5: Pipeline Health step names that ONLY EVER log `failure`
// (there is no matching success row on a clean run), so the "most recent
// outcome is failure" rule above kept them red for the whole 250-row window
// (~2-4 weeks) after ONE transient mirror error. For these names a failure
// older than HEALTH_FAILURE_ONLY_MAX_AGE_MS_ is treated as aged out (named in
// the row's hint, not flagged); a recurring failure re-lands inside the
// window every day and stays flagged. Every other step name keeps the M1 rule:
// it logs successes, so its latest row IS the truth. Keep this list in sync
// with the failure-only names in INV-44.
var HEALTH_FAILURE_ONLY_MAX_AGE_MS_ = 4 * 86400000;   // Fri -> Tue morning stays visible
// F29 (cycle 261): the nightly historical sort check runs EVERY day (cdr-report,
// ~3 AM); past this its latest row is two missed nights old, so the row says
// STALE instead of repeating an old verdict as current.
var HEALTH_HISTORICAL_SORT_MAX_AGE_MS_ = 2 * 86400000;
// G3 / G5 (cycle 261 E1): the two detector windows. The ledger spans a month of
// workdays; the queue check spans the per-queue split's capture window (the
// ~14-day Call_Legs horizon, Operator State #40), since an older date may
// carry no split at all.
var HEALTH_PERCALL_LEDGER_DAYS_ = 30;
var HEALTH_QUEUE_UNMAPPED_DAYS_ = 14;

/** PURE. 'YYYY-MM-DD' minus n calendar days (UTC noon, DST-safe). */
function healthIsoMinusDays_(iso, n) {
  var p = String(iso || '').split('-');
  var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2], 12) - n * 86400000);
  return d.toISOString().slice(0, 10);
}
var HEALTH_FAILURE_ONLY_STEPS_ = [
  'processIntegratedHistory:CDR:neon',
  'processIntegratedHistory:QCD:neon',
  'processIntegratedHistory:Direct:neon',
  'buildDQE:neon',
  'processIntegratedHistory:CSR-guard',
  'neonMirror:gave-up',
  'bulkBackfill:QCD',
  'bulkBackfill:CSR',
  'bulkBackfill:CDR',               // CR-9: the bulk-path CDR Historical force-loss guard
  'processBatchArchive:CDR:neon',   // ING-3
  'processBatchArchive:QCD:neon',
  'neonMirror:enqueue',             // PIPE-6: a deferred-mirror date that was never queued
  'bulkBackfill:DQE-guard',         // RB-1: a bulk date whose DQE rebuild failed (the per-date
  'bulkBackfill:Direct-guard',      //      :DQE / :Direct rows are superseded by the next date's success)
  'buildDQE:roster',                // CAP-2: a DQE build that ran without the roster / alias read
  'buildDQE:sort',                  // CAP-7: its post-write sort threw (the rows are written)
  'perCall:roster',                 // BRS-3: a per-call capture that ran without the roster / alias read
];

function healthFailureOnlyStep_(step) {
  return HEALTH_FAILURE_ONLY_STEPS_.indexOf(String(step || '')) !== -1;
}

/**
 * Age in ms of a stamp, or null when unparseable. Accepts the Pipeline
 * Health reader's 'yyyy-MM-dd HH:mm' (script-TZ wall clock, parsed as local
 * time -- the Apps Script runtime IS the script TZ) and ISO instants (the
 * engines' `*_LAST` properties, `new Date().toISOString()`).
 */
/**
 * O-9 (broad-scan 2026-09-17): the OPS-8 outcome-string contract, in ONE place.
 * An outcome is HEALTHY iff it starts with `ok`. Otherwise it is BAD when it
 * carries a failure word anywhere, or LEADS with one of the engine-specific
 * prefixes below. A did-nothing run must never produce an `ok` prefix (O-1:
 * CacheWarm's all-failed run said "ok (0 warmed, 16 failed)" and rendered
 * green); an engine that adds a new not-ok state adds its prefix HERE and to
 * the table test in system-health.test.js, never a bespoke regex at a row.
 *   MISSED / LATE / EMPTY / PARTIAL / NO-SUBSCRIBERS -- the queue report
 *   GAPS / FAILED-PROBE -- the coverage checks   SILENT / INCONCLUSIVE -- watchdogs
 *   stale -- the ingest watchdog's own verdict ("stale (alert sent)") read GREEN
 *   UNPARSEABLE -- PipelineWatch could not dedup a failure row (OD-7)
 *   SKIPPED-LOCK -- a digest cadence dropped on lock contention (O-5)
 *   WARN -- the Neon backup finished but needs attention (BU-2: workbook near the cell cap)
 */
var HEALTH_BAD_PREFIXES_ = Object.freeze([
  'MISSED', 'LATE', 'EMPTY', 'PARTIAL', 'NO-SUBSCRIBERS', 'GAPS', 'FAILED-PROBE',
  'SILENT', 'INCONCLUSIVE', 'UNPARSEABLE', 'SKIPPED-LOCK', 'stale',
  'WARN',   // BU-2: a backup that finished but needs attention (workbook near the cell cap)
]);
function healthOutcomeIsBad_(res) {
  var r = String(res || '');
  if (/^ok\b/i.test(r)) return false;
  if (/fail|error|unreachable|skipped/i.test(r)) return true;
  for (var i = 0; i < HEALTH_BAD_PREFIXES_.length; i++) {
    var p = HEALTH_BAD_PREFIXES_[i];
    if (new RegExp('^' + p + '\\b', p === 'stale' ? 'i' : '').test(r)) return true;
  }
  return false;
}

/**
 * O-9: extra allowance for company holidays between a recorded outcome and
 * now -- one day per holiday, bounded to a 14-day scan. 0 when the holiday
 * layer is not loaded or the stamp is unreadable.
 */
function healthHolidayCreditMs_(atIso, nowMs) {
  try {
    if (typeof isCompanyHoliday_ !== 'function') return 0;
    var atMs = Date.parse(String(atIso || ''));
    if (!isFinite(atMs)) return 0;
    var credit = 0;
    for (var d = 1; d <= 14; d++) {
      var t = atMs + d * 86400000;
      if (t > nowMs) break;
      if (isCompanyHoliday_(Utilities.formatDate(new Date(t), TZ, 'yyyy-MM-dd'))) credit += 86400000;
    }
    return credit;
  } catch (e) { return 0; }
}

function healthAgeMs_(stamp, nowMs) {
  var s = String(stamp || '').trim();
  if (!s) return null;
  var t;
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (m) t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
  else t = new Date(s).getTime();
  if (isNaN(t)) return null;
  return (nowMs || Date.now()) - t;
}

// B4: warn when fewer than this many emails remain for the day. Absolute, not
// a percentage, because the quota is plan-dependent (~100/day consumer, ~1500
// Workspace) and the app cannot read which plan it is on -- below ~50 the
// alert channel is at risk on either.
var MAIL_QUOTA_WARN_FLOOR_ = 50;
// ENG-5: a started send with no later outcome, older than this, was killed.
// Comfortably past the 6-minute execution ceiling so a send in flight while
// the admin loads the page is not flagged.
var HEALTH_SEND_INTERRUPTED_MS_ = 30 * 60000;
// B2/ENG-1 (broad-scan 2026-10-12): a DEFERRED outcome (alerts / digests
// waiting on the morning import) is a promise that a one-shot retry follows
// within ALERTS_RETRY_MINUTES_ / DIGEST_DAILY_RETRY_MINUTES (60 min). Past
// this age the retry chain was lost -- the retry trigger never ran, or was
// deleted -- and that day's sends will never happen, while the row read green
// until the 4-day STALE check. Generous: two retry intervals plus slack.
var HEALTH_DEFERRED_MAX_MS_ = 3 * 3600000;
// R47: Google's hard per-spreadsheet cell cap and the point this page warns.
// Kept in step with cdr-report/sheetSpace.js's copies by cross-file-pins.
var WORKBOOK_CELL_CAP_ = 10000000;
var WORKBOOK_CELL_WARN_PCT_ = 80;
// F30 (cycle 261): cdr-report's repair-backup workbook keeps the newest
// HR_BACKUP_KEEP_ snapshots per sheet (sheetRepairs.js; cross-file-pins keeps
// this copy equal), each a whole-grid copy -- so a full set of DQE snapshots
// costs KEEP x DQE's ALLOCATED grid against that workbook's own 10M cap.
var HEALTH_HR_BACKUP_KEEP_ = 6;
// PROPS-1 (reflect 207-211): the dashboard's Script Properties store has a
// 500 KB TOTAL quota shared by every key -- operator config, engine stamps
// and the escalation outage snapshots (rows + threads, ~96 KB at their
// ceilings). A full store makes EVERY setProperty in the project throw,
// including the engines' *_LAST outcome writes, and nothing else on this
// page sees it coming.
var PROPS_STORE_CAP_BYTES_ = 500 * 1024;
var PROPS_STORE_WARN_PCT_ = 80;

/** PROPS-1 (PURE): UTF-8 byte length of a string (what the quota counts). */
function propsUtf8Bytes_(str) {
  var s = String(str == null ? '' : str), n = 0;
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) { n += 4; i++; }   // surrogate pair
    else n += 3;
  }
  return n;
}

/**
 * PROPS-1 (PURE): props map -> { bytes, pct, top: [{ name, bytes }] } where
 * `top` ranks key FAMILIES -- numbered chunks (ESC_SNAPSHOT_3, ..._ACT_2)
 * fold into one "<prefix>*" entry -- so the largest spender is named, not
 * its fifth chunk. Sizes only: a value never leaves this function.
 */
function propsStoreUsage_(props) {
  var fam = {}, total = 0;
  Object.keys(props || {}).forEach(function (k) {
    var b = propsUtf8Bytes_(k) + propsUtf8Bytes_(props[k]);
    total += b;
    var name = /_\d+$/.test(k) ? k.replace(/\d+$/, '*') : k;
    fam[name] = (fam[name] || 0) + b;
  });
  var top = Object.keys(fam).map(function (n) { return { name: n, bytes: fam[n] }; })
    .sort(function (a, b) { return b.bytes - a.bytes || (a.name < b.name ? -1 : 1); }).slice(0, 3);
  return { bytes: total, pct: Math.round((total / PROPS_STORE_CAP_BYTES_) * 100), top: top };
}

function getSystemHealth(req) {
  assertAdmin_();
  // R21 (owner: "the full report takes a long time to load"): the two Neon
  // mirror probes are the only rows that open a LIVE Neon connection, and a
  // free-tier cold start (outside the keep-warm window) makes them the whole
  // wait. `part` lets the client fetch in two passes -- 'fast' (everything
  // else: property reads + bounded sheet tails) paints immediately, 'neon'
  // (the shared-conn mirror block) streams in when the probe lands. Omitted
  // (or 'all') = the full payload, byte-identical to before, so editor runs
  // and the existing tests are unchanged.
  var part = String((req && req.part) || 'all');
  var rows = [];
  var add = function (section, key, label, status, value, hint) {
    rows.push({ section: section, key: key, label: label, status: status,
                value: String(value == null ? '' : value), hint: hint || '' });
  };
  // CH-4 (Batch 15): each section is its own helper below, in page order.
  // They share only `ctx`: the props handle, whether Neon is configured, the
  // Pipeline Health rows (pipeline -> historical-sort) and the installed
  // trigger map (triggers -> outcomes). The payload is pinned byte for byte by
  // tests/unit/ch4-split-snapshot.test.js.
  var ctx = { part: part, props: null, neonConfigured: false, phRows: undefined, installed: undefined };
  try {
    ctx.props = PropertiesService.getScriptProperties();
    ctx.neonConfigured = !!ctx.props.getProperty('NEON_HOST');
  } catch (eNc) { ctx.neonConfigured = false; }

  if (part !== 'neon') {
    healthPresenceRows_(add);
    healthFreshnessRow_(add);
    healthPipelineRows_(add, ctx);
    healthHistoricalSortRow_(add, ctx);
    healthInv16SkewRow_(add, ctx);
    healthDeployCurrencyRow_(add, ctx);   // G4
    healthRuleRegisterRow_(add);   // ST3
    healthHistoryOwedRow_(add);    // HST-1
    healthRunLedgerRows_(add);     // RLG-1 / RLG-2
    healthNeonConfigRows_(add, ctx);
  }
  if (part !== 'fast') healthNeonLiveRows_(add, ctx);
  if (part !== 'neon') {
    healthTriggerRows_(add, ctx);
    healthOutcomeRows_(add, ctx);
    healthReleaseRows_(add, ctx);   // ST4
    healthBackupScrubRow_(add, ctx);
    healthBeaconRow_(add);
    healthConfigRows_(add, ctx);
    healthPropsInventoryRows_(add);
    healthSetupSheetsRow_(add);
    healthWorkbookCellsRow_(add);
    healthFallbackTabRows_(add, ctx);   // OFB-2
    healthUnmappedQueueRow_(add, ctx);   // G5 (sheet read source)
    healthUsageRows_(add);
  }
  if (part === 'neon') healthUnmappedQueueRow_(add, ctx);   // G5 (neon read source)

  var warnCount = rows.filter(function (r) { return r.status === 'warn'; }).length;
  return { generatedAt: new Date().toISOString(), rows: rows, warnCount: warnCount, part: part };
}

/** CH-4: Health section -- live presence (who has the app open). */
function healthPresenceRows_(add) {
  // ── Live presence (who is using the app right now) ──────────────────
  // Owner request: a pre-deploy glance -- "is anyone mid-session before I
  // roll a new version?". Fed by the recordPresence heartbeat below; every
  // row is muted (presence is information, not a health state). First
  // section on purpose: it's the row the owner opens this page for.
  try {
    var live = readPresence_();
    if (!live.length) {
      add('presence', 'presence-now', 'Active now (last ~' + Math.round(PRESENCE_ACTIVE_SEC_ / 60) + ' min)',
        'muted', 'nobody active', 'Heartbeats arrive only from open, visible tabs on the current deploy.');
    } else {
      add('presence', 'presence-now', 'Active now (last ~' + Math.round(PRESENCE_ACTIVE_SEC_ / 60) + ' min)',
        'muted', live.length + ' user(s) with an open tab',
        'A mid-session redeploy can strand these users on a stale client until they reload.');
      live.forEach(function (u) {
        add('presence', 'presence-' + u.email, u.email, 'muted',
          u.role + ' · ' + (u.page || '?') + ' · '
          + (u.ageSec < 60 ? 'just now' : Math.round(u.ageSec / 60) + 'm ago'));
      });
    }
  } catch (e) { add('presence', 'presence-now', 'Active now', 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- DQE build freshness. */
function healthFreshnessRow_(add) {
  // ── Pipeline freshness ──────────────────────────────────────────────
  try {
    var fresh = computeOverviewPipelineFreshness_();
    if (!fresh) {
      add('pipeline', 'dqe-fresh', 'DQE build freshness', 'warn', 'no Pipeline Health rows',
        'Pipeline Health sheet empty/missing — run setup() and check the import triggers (Operator State #8/#11).');
    } else if (fresh.isStale) {
      add('pipeline', 'dqe-fresh', 'DQE build freshness', 'warn',
        fresh.latestTimestamp ? ('last fresh build ' + fresh.latestTimestamp + ' (' + fresh.hoursSinceFresh + 'h ago)') : 'no fresh build on record',
        'No fresh DQE rows in ' + OVERVIEW_PIPELINE_STALE_HOURS + 'h+ — the daily import or DQE rebuild likely didn\'t run (Operator State #1/#8/#11).');
    } else {
      add('pipeline', 'dqe-fresh', 'DQE build freshness', 'ok',
        fresh.latestTimestamp + ' (' + fresh.hoursSinceFresh + 'h ago)');
    }
  } catch (e) { add('pipeline', 'dqe-fresh', 'DQE build freshness', 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- build stamp, Call_Legs horizon, recent step failures (sets ctx.phRows). */
function healthPipelineRows_(add, ctx) {
  // ── Recent pipeline step failures (the single trustworthy signal) ────
  // Flags a step ONLY when its MOST RECENT outcome is `failure` -- a step that
  // failed then recovered (its latest row is `success`) is NOT flagged, so this
  // never cries wolf about a fixed blip (the OPS-8/M1 lesson). Catches every
  // step name in one place: the CDR/QCD/DQE/Inbound sheet writes, the `:neon`
  // inline-mirror failures (L7), the `buildDQE:neon` (F4) / `:Inbound` (F9)
  // rows, and the deferred `neonMirror:*` drains -- so the admin doesn't have
  // to scan Pipeline Health by eye to know something is currently broken.
  try {
    // E3: which build is actually serving. deploy.sh stamps BuildStamp.gs at
    // push time (UTC + git SHA + branch); a bare `clasp push -f` ships the
    // committed placeholder instead, so "unstamped" is itself information --
    // the last push bypassed the deploy helper and its CI gates. Always
    // muted: a manual push is legitimate (the hint says what it means), and
    // an out-of-date SHA is for the OPERATOR to compare against git -- this
    // code cannot know what main's head is.
    try {
      var stamp = (typeof BUILD_STAMP_ === 'string' && BUILD_STAMP_)
        ? BUILD_STAMP_ : 'unknown (BuildStamp.gs not in this deployment — pre-E3 push)';
      add('pipeline', 'build-stamp', 'Deployed build (BuildStamp.gs)', 'muted', stamp,
        /unstamped|unknown/.test(stamp)
          ? 'The serving code was last pushed OUTSIDE scripts/deploy.sh, so no CI '
            + 'gate ran against exactly what went live (TST-7/F-10). Compare '
            + 'Manage deployments\' timestamp against git before trusting freshness.'
          : 'Compare the SHA against origin/main to check the deployed version is '
            + 'current (Operator State #2).');
    } catch (eStamp) { /* best-effort -- never costs the page */ }

    // E1 (fast half): the Call_Legs retention HORIZON -- which per-day leg
    // sheets still exist, read from the workbook itself. Everything the
    // ~14-day prune bounds (the inbound/outbound backfills, the queue-split
    // backfill #40) is recoverable only for these dates; the neon-part
    // 'retention-risk' row below cross-references which of them the per-call
    // tables are actually missing. Sheet-only, so it renders even mid-outage
    // -- which is precisely when the deadline matters.
    try {
      // BRS-8: the tabs live in the CDR Import workbook, not this project's own
      // (ncCallLegsHorizon_). A workbook that was not read is said to be not
      // read -- "no sheets found" is kept for one that was read and has none.
      var legsHz = (typeof ncCallLegsHorizon_ === 'function') ? ncCallLegsHorizon_() : null;
      if (legsHz && legsHz.state !== 'ok') {
        add('pipeline', 'legs-horizon', 'Call_Legs retention horizon', 'warn',
          legsHz.state === 'unset'
            ? 'not checked — CDR_IMPORT_SS_ID is not set'
            : 'not checked — the CDR Import workbook could not be opened',
          (legsHz.state === 'unset'
            ? 'The Call_Legs_* tabs are in the CDR Import workbook. Set the CDR_IMPORT_SS_ID '
              + 'Script Property on this project to that workbook\'s id (Operator State #95). '
            : 'CDR_IMPORT_SS_ID is set but the workbook did not open: ' + legsHz.error + '. '
              + 'Check the id and that this account can open it. ')
          + 'Until then this row and "Per-call tables vs retention window" cannot say which '
          + 'dates are still rebuildable.');
      } else if (legsHz) {
        var legs = legsHz.dates;
        add('pipeline', 'legs-horizon', 'Call_Legs retention horizon', 'muted',
          legs.length
            ? legs.length + ' day-sheet(s) alive: ' + legs[0] + ' … ' + legs[legs.length - 1]
            : 'no Call_Legs_* sheets found',
          legs.length
            ? 'These are the ONLY dates the per-call tables (inbound/outbound), '
              + 'journeys and the queue split (#40) can still be rebuilt from; the '
              + 'daily prune (#43) removes each ~' + ((typeof NC_RETENTION_DAYS_ !== 'undefined') ? NC_RETENTION_DAYS_ : 14)
              + ' days after its date. See the retention-risk row for which of them '
              + 'Neon is missing.'
            : 'Either a brand-new install (no import yet) or the prune removed '
              + 'everything -- if an import ran today a sheet should exist; check #43.');
      }
    } catch (eLegs) { add('pipeline', 'legs-horizon', 'Call_Legs retention horizon', 'warn', 'probe failed', String(eLegs && eLegs.message || eLegs)); }

    var phScan = HEALTH_PIPELINE_SCAN_ROWS;
    var phRows = ctx.phRows = (typeof readPipelineHealth_ === 'function') ? readPipelineHealth_(phScan) : [];
    if (!phRows || !phRows.length) {
      add('pipeline', 'pipe-failures', 'Recent pipeline step failures', 'muted', 'no Pipeline Health rows');
    } else {
      var latestByStep = {};   // readPipelineHealth_ returns NEWEST-first, so first-seen per step is its latest
      phRows.forEach(function (r) { if (r && r.step && !(r.step in latestByStep)) latestByStep[r.step] = r; });
      var agedOut = [];
      var nowMs = Date.now();
      var failingSteps = Object.keys(latestByStep).filter(function (s) {
        var r = latestByStep[s];
        if (String(r.status || '').toLowerCase() !== 'failure') return false;
        // O-3 / C2-5: a failure-only step name has no success row to recover
        // with, so age it out instead of flagging it for the whole window.
        if (healthFailureOnlyStep_(s)) {
          var age = healthAgeMs_(r.timestamp, nowMs);
          if (age != null && age > HEALTH_FAILURE_ONLY_MAX_AGE_MS_) { agedOut.push(s); return false; }
        }
        return true;
      });
      var agedHint = agedOut.length
        ? ' ' + agedOut.length + ' failure-only step(s) whose last failure is older than '
          + Math.round(HEALTH_FAILURE_ONLY_MAX_AGE_MS_ / 86400000) + ' days are not flagged ('
          + agedOut.join(', ') + ') — they never log a success row, so an old failure is not a live one.'
        : '';
      if (!failingSteps.length) {
        // Say what was MEASURED, not what is true. This row can only see the
        // scanned window, and "no step currently failing" overstated that into
        // an unqualified all-clear -- a step whose last row has scrolled out is
        // indistinguishable from one that never failed.
        add('pipeline', 'pipe-failures', 'Recent pipeline step failures', 'ok',
          'no step failing in the last ' + phScan + ' entries',
          'Scope: the newest ' + phScan + ' Pipeline Health rows (' + phRows.length
          + ' present). A step whose most recent row is older than that window is '
          + 'not assessed here — see Alerts modal → Pipeline Health for the full log.' + agedHint);
      } else {
        var latestFail = latestByStep[failingSteps[0]];
        add('pipeline', 'pipe-failures', 'Recent pipeline step failures', 'warn',
          failingSteps.length + ' step(s) whose latest outcome is failure: ' + failingSteps.join(', '),
          'Most recent: ' + failingSteps[0] + (latestFail.timestamp ? ' @ ' + latestFail.timestamp : '')
          + (latestFail.notes ? ' — ' + latestFail.notes : '')
          + '. See Alerts modal → Pipeline Health for the full Notes.' + agedHint);
      }
    }
  } catch (e) { add('pipeline', 'pipe-failures', 'Recent pipeline step failures', 'warn', 'probe failed', String(e && e.message || e)); }
}

/**
 * F40 (broad-scan 2026-10-14). PURE. The newest INV-16 hash each sibling
 * project reported on Pipeline Health, from the `| <project> inv16 <hex>`
 * token deploy.sh appends to their build stamps (rows newest first).
 * Returns { 'cdr-import': {hash, timestamp}|undefined, 'cdr-report': ... }.
 */
function healthInv16Latest_(phRows) {
  var out = {};
  (phRows || []).forEach(function (r) {
    var m = /\b(cdr-import|cdr-report) inv16 ([0-9a-f]{8})\b/.exec(String((r && r.notes) || ''));
    if (m && !out[m[1]]) out[m[1]] = { hash: m[2], timestamp: String(r.timestamp || '') };
  });
  return out;
}

/** F40: Health section -- do the two projects that share the INV-16 pair run the same copy? */
function healthInv16SkewRow_(add, ctx) {
  try {
    var latest = healthInv16Latest_(ctx.phRows || []);
    var imp = latest['cdr-import'], rep = latest['cdr-report'];
    if (!imp || !rep) {
      add('pipeline', 'inv16-skew', 'INV-16 pair: same rules in both projects', 'muted',
        'not reported yet' + (imp || rep ? ' by ' + (imp ? 'cdr-report' : 'cdr-import') : ''),
        'Each project reports the hash of the neonWrite.js + buildDQEHistoricalData.js copy it runs '
        + 'once it has been pushed with scripts/deploy.sh and has run (cdr-import: the daily import; '
        + 'cdr-report: its DQE build). A bare `clasp push -f` reports nothing.');
    } else if (imp.hash !== rep.hash) {
      add('pipeline', 'inv16-skew', 'INV-16 pair: same rules in both projects', 'warn',
        'cdr-import runs ' + imp.hash + ', cdr-report runs ' + rep.hash,
        'The two projects run DIFFERENT copies of the shared DQE rules -- one of them was deployed '
        + 'after an INV-16 edit and the other was not, so its DQE build still uses the old rules. '
        + 'Deploy the other with scripts/deploy.sh (Operator State #2).');
    } else {
      add('pipeline', 'inv16-skew', 'INV-16 pair: same rules in both projects', 'ok',
        'both run ' + imp.hash, '');
    }
  } catch (eS) { /* best-effort -- never costs the page */ }
}

/**
 * G4 (broad-scan 259, E3): PURE. Parses one deploy.sh build stamp -- the
 * dashboard's BUILD_STAMP_, or a sibling's `build: <stamp>` riding a Pipeline
 * Health note -- into { ts, git, trees: {d, i, r} } (null when the stamp is
 * the placeholder or predates the G4 `trees` token).
 */
function healthParseDeployStamp_(text) {
  var str = String(text || '');
  var ts = /deploy\.sh (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)/.exec(str);
  var trees = /\btrees d=([0-9a-f]{8}) i=([0-9a-f]{8}) r=([0-9a-f]{8})\b/.exec(str);
  if (!ts || !trees) return null;
  var git = /\| git ([^\s|]+)/.exec(str);
  return { ts: ts[1], git: git ? git[1] : '?', trees: { d: trees[1], i: trees[2], r: trees[3] } };
}

/**
 * G4: PURE. The newest parsed stamp per project: the dashboard's from its own
 * BUILD_STAMP_, each sibling's from the newest Pipeline Health note naming it
 * (the F40 `<project> inv16` token; rows newest first).
 */
function healthDeployStamps_(phRows, dashStamp) {
  var out = { dashboard: healthParseDeployStamp_(dashStamp) };
  (phRows || []).forEach(function (r) {
    var note = String((r && r.notes) || '');
    var m = /\b(cdr-import|cdr-report) inv16 [0-9a-f]{8}\b/.exec(note);
    if (!m || out[m[1]]) return;
    var p = healthParseDeployStamp_(note);
    if (p) out[m[1]] = p;
  });
  return out;
}

/**
 * G4: PURE verdict. The newest deploy (by stamp time) stands in for HEAD: its
 * `trees` token records every project's code as that checkout held it. A
 * project whose OWN deployed hash differs from that record is running older
 * (or different) code. A project untouched since its last deploy hashes the
 * same, so it never reads as behind for a change it did not need.
 * Returns { status: 'ok'|'warn'|'muted', value, hint }.
 */
function healthDeployCurrency_(stamps) {
  var KEY = { dashboard: 'd', 'cdr-import': 'i', 'cdr-report': 'r' };
  var names = ['dashboard', 'cdr-import', 'cdr-report'];
  var missing = names.filter(function (n) { return !stamps[n]; });
  if (missing.length) {
    return { status: 'muted', value: 'not reported yet by ' + missing.join(', '),
      hint: 'Each project reports the code it runs once it has been pushed with scripts/deploy.sh '
        + '(the dashboard at once; cdr-import after its next daily import; cdr-report after its next DQE build). '
        + 'A bare `clasp push -f` reports nothing.' };
  }
  var ref = names.reduce(function (best, n) { return (!best || stamps[n].ts > stamps[best].ts) ? n : best; }, null);
  var behind = names.filter(function (n) { return stamps[n].trees[KEY[n]] !== stamps[ref].trees[KEY[n]]; });
  var refLabel = ref + ' deployed ' + stamps[ref].ts + ' from git ' + stamps[ref].git;
  if (!behind.length) {
    return { status: 'ok', value: 'all three run the code the newest deploy saw (' + refLabel + ')', hint: '' };
  }
  return { status: 'warn', value: behind.join(', ') + ' behind the newest deploy (' + refLabel + ')',
    hint: 'Each project\'s deployed code differs from what the newest deploy\'s checkout held for it, so it '
      + 'is running older (or different) code. Deploy ' + behind.join(' and ') + ' with scripts/deploy.sh '
      + '(Operator State #2). Commits that were never deployed anywhere are invisible here -- the newest '
      + 'deploy stands in for HEAD.' };
}

/** G4: Health section -- are all three projects running the code of the newest deploy? */
function healthDeployCurrencyRow_(add, ctx) {
  try {
    var dash = (typeof BUILD_STAMP_ === 'string') ? BUILD_STAMP_ : '';
    var v = healthDeployCurrency_(healthDeployStamps_(ctx.phRows || [], dash));
    add('pipeline', 'deploy-currency', 'Deployed code: all projects current', v.status, v.value, v.hint);
  } catch (eD) { /* best-effort -- never costs the page */ }
}

/** CH-4: Health section -- the nightly historical sort check (reads ctx.phRows). */
function healthHistoricalSortRow_(add, ctx) {
  // ── Batch 4 / Phase 2: the nightly historical sort check ─────────────
  // cdr-report's Script Properties are NOT this project's, so the check's
  // outcome cannot travel as a *_LAST property; it travels as
  // `historicalSort:<sheet>` Pipeline Health rows (INV-44) and this row reads
  // the LATEST one per sheet inside the same scanned window as pipe-failures
  // (which also flags a failing one -- this row says what it MEANS).
  try {
    var hsPrefix = 'historicalSort:';
    var hsAll = ctx.phRows || [];   // CH-4: the rows the pipe-failures section read (undefined when it threw)
    var hsLatest = {};
    hsAll.forEach(function (r) {
      if (r && r.step && String(r.step).indexOf(hsPrefix) === 0 && !(r.step in hsLatest)) hsLatest[r.step] = r;
    });
    var hsKeys = Object.keys(hsLatest).sort();
    var hsName = function (k) { return String(k).slice(hsPrefix.length); };
    var hsHead = function (k) { return String(hsLatest[k].notes || '').split(' -- ')[0]; };
    var hsIsFail = function (k) { return String(hsLatest[k].status || '').toLowerCase() === 'failure'; };
    if (!hsKeys.length) {
      add('pipeline', 'historical-sort', 'Nightly historical sort check', 'muted',
        'no historicalSort rows in the last ' + HEALTH_PIPELINE_SCAN_ROWS + ' entries',
        'Not installed, disabled (HISTORICAL_SORT_ENABLED lives in the cdr-report project), or its '
        + 'rows have scrolled out of the window. Install from CDR Report → CDR Tools → Nightly '
        + 'Historical Sort Check (Operator State #61).');
    } else {
      var hsFailing = hsKeys.filter(hsIsFail);
      var hsSorted  = hsKeys.filter(function (k) { return !hsIsFail(k) && /^sorted/.test(String(hsLatest[k].notes || '')); });
      var hsSkipped = hsKeys.filter(function (k) { return !hsIsFail(k) && /^skipped/.test(String(hsLatest[k].notes || '')); });
      var hsNewest  = hsKeys.map(function (k) { return String(hsLatest[k].timestamp || ''); }).sort().pop() || '';
      var hsAge = healthAgeMs_(hsNewest, Date.now());
      if (hsAge != null && hsAge > HEALTH_HISTORICAL_SORT_MAX_AGE_MS_) {
        add('pipeline', 'historical-sort', 'Nightly historical sort check', 'warn',
          'stale: no run recorded for ' + Math.floor(hsAge / 86400000) + ' days (latest row ' + hsNewest + ')',
          'The check runs every night, so this is a stopped trigger, HISTORICAL_SORT_ENABLED switched off in '
          + 'the cdr-report project, or a run killed before it wrote its rows. The last verdict was: '
          + (hsFailing.length ? hsFailing.length + ' sheet(s) failing' : 'no failures') + '. Re-install from CDR '
          + 'Report → CDR Tools → Nightly Historical Sort Check (Operator State #61).');
      } else if (hsFailing.length) {
        add('pipeline', 'historical-sort', 'Nightly historical sort check', 'warn',
          hsFailing.length + ' sheet(s) the check could not fix: '
            + hsFailing.map(function (k) { return hsName(k) + ' (' + hsHead(k) + ')'; }).join('; '),
          'A MIXED-TYPE / TZ-SPLIT / UNPARSED date column needs its repair (previewHistoricalDateColumns → '
          + 'the matching repair*), not a sort; a STALE-POINTER row is an abandoned backfill *_RESUME '
          + 'pointer (finish that backfill or delete the property, CRT-6); BULK-MARKER-UNREADABLE (F28) and a "check threw" or bulk-path '
          + '"sort threw" row clears on the next clean nightly run. Latest row ' + hsNewest + '. Operator State #61.');
      } else if (hsSorted.length) {
        add('pipeline', 'historical-sort', 'Nightly historical sort check', 'warn',
          hsSorted.length + ' sheet(s) needed sorting on the latest run: '
            + hsSorted.map(function (k) { return hsName(k) + ' (' + hsHead(k) + ')'; }).join('; '),
          'One night after a reprocess (Operator State #56) is expected; a sheet that needs sorting EVERY '
          + 'night is a writer appending out of order — find the writer, not the sort. Latest row '
          + hsNewest + '.');
      } else if (hsSkipped.length) {
        // CRT-6: a pointer now defers only the sheet it indexes, so a run can
        // be part-checked; name the deferred sheets instead of folding them
        // into a green "none needed sorting".
        add('pipeline', 'historical-sort', 'Nightly historical sort check', 'muted',
          hsSkipped.length + ' of ' + hsKeys.length + ' sheet(s) deferred on the latest run: '
            + hsSkipped.map(function (k) {
                return hsName(k) + ' (' + String(hsLatest[k].notes || '').replace(/^skipped -- /, '') + ')';
              }).join('; '),
          'A sheet defers while a backfill *_RESUME pointer into THAT sheet is set (a sort would reset it) '
          + 'and is re-checked once the backfill clears its pointer; a pointer older than 3 days turns '
          + 'into a STALE-POINTER failure. Latest row ' + hsNewest + '.');
      } else {
        add('pipeline', 'historical-sort', 'Nightly historical sort check', 'ok',
          hsKeys.length + ' sheet(s) checked, none needed sorting (' + hsKeys.map(hsName).join(', ') + ')',
          'Latest row ' + hsNewest + '. Nightly, per historical sheet: the date column must be single-typed '
          + 'AND in date order with no TZ split; only a single-typed out-of-order column is sorted.');
      }
    }
  } catch (eHs) { add('pipeline', 'historical-sort', 'Nightly historical sort check', 'warn', 'probe failed', String(eHs && eHs.message || eHs)); }
}

/** PURE. The Health `percall-read` verdict: { status, value, hint }. Fail counts age out after a day. */
function perCallReadVerdict_(raw, nowMs) {
  var all = {};
  try { all = JSON.parse(raw || '{}') || {}; } catch (e) { all = {}; }
  var rows = Object.keys(all).filter(function (k) {
    return all[k] && nowMs - (Number(all[k].at) || 0) <= PERCALL_READ_WINDOW_MS_;
  }).map(function (k) {
    return { label: PERCALL_READ_LABELS_[k] || k, at: Number(all[k].at), t: Number(all[k].timeouts) || 0, e: Number(all[k].errors) || 0 };
  }).sort(function (a, b) { return (b.t + b.e) - (a.t + a.e) || (a.label < b.label ? -1 : 1); });
  if (!rows.length) return { status: 'ok', value: 'no failed read on record in the last day', hint: '' };
  var timedOut = rows.some(function (r) { return r.t > 0; });
  return {
    status: 'warn',
    value: rows.map(function (r) {
      return r.label + ': ' + [r.t ? r.t + ' timed out' : '', r.e ? r.e + ' failed' : ''].filter(Boolean).join(', ')
        + ' (last ' + Utilities.formatDate(new Date(r.at), TZ, 'MMM d HH:mm') + ')';
    }).join(' · '),
    hint: 'Neon accepted the connection but did not answer these reads, so the page showed its sheet copy instead. '
      + (timedOut ? 'A timeout is a query that ran past the 30-second limit: the viewer waits that long on '
        + 'every load, because a fallback is never cached. A one-off is usually Neon waking up; one that repeats is a window too wide '
        + 'or a table that needs an index (Operator State #20). ' : '')
      + 'The error itself is in the dashboard project\'s Executions list. Ages out a day after the last failure.',
  };
}

/** CH-4: Health section -- Neon config, read volume, mail quota, read sources (sets ctx.neonConfigured). */
function healthNeonConfigRows_(add, ctx) {
  // ── Neon ────────────────────────────────────────────────────────────
  var props = ctx.props || PropertiesService.getScriptProperties();   // first use: throws as before when the service does
  ctx.props = props;
  var neonConfigured = false;
  try {
    neonConfigured = !!props.getProperty('NEON_HOST');
    add('neon', 'neon-conf', 'Neon connection (NEON_* properties)',
      neonConfigured ? 'ok' : 'warn', neonConfigured ? 'configured' : 'not configured',
      neonConfigured ? '' : 'Escalations, Inbound, Caller Lookup, and the F1 read-back need the NEON_* Script Properties (Operator State #18).');
  } catch (e) { add('neon', 'neon-conf', 'Neon connection', 'warn', 'probe failed', String(e && e.message || e)); }
  ctx.neonConfigured = neonConfigured;   // CH-4: the live block below reads it
  // F5: read VOLUME, not just reachability. The owner exhausted Neon's monthly
  // transfer allowance with managers live and the Neon-only surfaces went dark
  // for the rest of the month; every probe on this page said "reachable" right
  // up to the cliff, because a Neon that has spent its allowance is reachable.
  // Counted from OUR side (the json_agg payload lengths), so it is a FLOOR --
  // wire framing and any uninstrumented query are not in it. The hint says so:
  // over budget is proof of a problem, under budget is not proof of headroom.
  try {
    var eg = (typeof readNeonEgress_ === 'function') ? readNeonEgress_() : null;
    if (eg) {
      var mb = Math.round((eg.bytes / (1024 * 1024)) * 10) / 10;
      var val = mb + ' MB in ' + eg.reads + ' read(s), ' + eg.month + ' MTD';
      // No declared budget -> informational only. The plan's real allowance is
      // a billing fact this code cannot discover, and inventing a threshold
      // would either cry wolf or reassure wrongly.
      var st = 'muted';
      if (eg.budgetMb > 0) {
        val += ' — ' + eg.pctOfBudget + '% of the ' + eg.budgetMb + ' MB budget';
        st = eg.pctOfBudget >= 80 ? 'warn' : 'ok';
      }
      // Per-surface ranking (EA-1): egress reduction was blind with only the
      // total -- the biggest lever depends on WHICH reader is spending.
      if (eg.top && eg.top.length) {
        val += ' · top: ' + eg.top.map(function (t) {
          return t.surface + ' ' + (Math.round((t.bytes / (1024 * 1024)) * 10) / 10) + ' MB';
        }).join(', ');
      }
      add('neon', 'neon-egress', 'Neon read volume (month to date)', st, val,
        (eg.budgetMb > 0
          ? 'Warns at 80% of NEON_EGRESS_BUDGET_MB. '
          : 'Set the NEON_EGRESS_BUDGET_MB Script Property to your plan\'s monthly '
            + 'transfer allowance to turn this into a threshold. ')
        + 'Measured from the payloads this project pulls, so treat it as a FLOOR, '
        + 'not an exact meter — under budget is not proof of headroom. Counters '
        + 'reset on the 1st (UTC) and are lossy under concurrency by design. '
        + 'If this climbs fast, the biggest lever is the report cache TTL + the '
        + 'reportFreshnessTag_ key suffix (every cached serve is a read avoided).');
    }
  } catch (e) { add('neon', 'neon-egress', 'Neon read volume (month to date)', 'warn', 'probe failed', String(e && e.message || e)); }
  // B4: the OTHER shared, exhaustible resource. Alerts, digests, the Daily
  // Call Queue Report, DQE-build failure notices, sign-in notifications and
  // the client-error beacon all draw on ONE MailApp daily quota, and running
  // it dry is silent in the same way the Neon cap was: sends just stop. Quota
  // is per-account and plan-dependent (~100/day consumer, ~1500 Workspace), so
  // the floor below is deliberately absolute rather than a percentage -- under
  // ~50 remaining the alert channel is at risk on any plan.
  try {
    if (typeof MailApp !== 'undefined' && MailApp && typeof MailApp.getRemainingDailyQuota === 'function') {
      var quota = Number(MailApp.getRemainingDailyQuota());
      if (isFinite(quota)) {
        add('neon', 'mail-quota', 'Email quota remaining today',
          quota < MAIL_QUOTA_WARN_FLOOR_ ? 'warn' : 'ok', String(quota) + ' message(s)',
          quota < MAIL_QUOTA_WARN_FLOOR_
            ? 'Low. Alerts / digests / the queue report share this quota, and it '
              + 'resets on a rolling 24 h -- a run that exhausts it fails SILENTLY '
              + '(no send, no error surfaced to a manager). Check the Alert Log for '
              + 'a burst of preview sends and the client-error beacon for a report storm.'
            : 'Shared by alerts, digests, the Daily Call Queue Report, pipeline '
              + 'failure notices, sign-in notifications and the client-error beacon.');
      }
    }
  } catch (e) { add('neon', 'mail-quota', 'Email quota remaining today', 'warn', 'probe failed', String(e && e.message || e)); }
  try {
    var src = getDqeReadSource_();
    add('neon', 'dqe-source', 'DQE read source (DQE_READ_SOURCE)',
      'muted', src,
      src === 'neon' ? 'Reads come from dqe_history; sheet is the fallback.'
                     : 'Reads come from the DQE sheet; flip to neon after a clean runDqeParityCheck (Operator State #19).');
  } catch (e) { add('neon', 'dqe-source', 'DQE read source', 'warn', 'probe failed', String(e && e.message || e)); }
  try {
    var qsrc = (typeof getQcdReadSource_ === 'function') ? getQcdReadSource_() : 'sheet';
    add('neon', 'qcd-source', 'QCD read source (QCD_READ_SOURCE)', 'muted', qsrc,
      qsrc === 'neon' ? 'Queue-report reads come from qcd_history; sheet is the fallback.'
                      : 'Queue-report reads come from the QCD sheet; flip to neon after a clean runQcdParityCheck.');
  } catch (e) { add('neon', 'qcd-source', 'QCD read source', 'warn', 'probe failed', String(e && e.message || e)); }
  try {
    var cfgSrc = (typeof getConfigSource_ === 'function') ? getConfigSource_() : 'sheet';
    // RUN-10: under neon, read the Dept Config now and say so when THIS
    // request had to fall back to the sheet -- which is no longer written
    // under that setting, so its mappings can be out of date.
    var cfgFellBack = false;
    if (cfgSrc === 'neon' && typeof readDeptConfigRows_ === 'function' && typeof deptConfigFellBack_ === 'function') {
      try { readDeptConfigRows_(); cfgFellBack = deptConfigFellBack_(); } catch (cfe) { cfgFellBack = false; }
    }
    if (cfgFellBack) {
      add('neon', 'config-source', 'Config source (CONFIG_SOURCE)', 'warn', 'neon -- reading the SHEET (Neon unreachable)',
        'This request read Dept Config from the sheet because the Neon read failed. Under CONFIG_SOURCE=neon the sheets '
        + 'are not written, so queue mappings, alert rules and digest subscribers may be out of date until Neon is back.');
    } else {
      add('neon', 'config-source', 'Config source (CONFIG_SOURCE)', 'muted', cfgSrc,
        cfgSrc === 'neon' ? 'Dept/Alert/Digest Config read+write Neon tables.' : 'Config sheets are authoritative (default).');
    }
  } catch (e) { add('neon', 'config-source', 'Config source', 'warn', 'probe failed', String(e && e.message || e)); }
  try {
    var rh = computeNeonReadHealth_();
    if (!rh.configured || (rh.source !== 'neon' && rh.status === 'ok')) {
      add('neon', 'read-health', 'Neon read-back health', 'muted', 'n/a (reads on sheet, no failure on record)');
    } else if (rh.status === 'ok') {
      add('neon', 'read-health', 'Neon read-back health', 'ok', 'no failures on record');
    } else {
      add('neon', 'read-health', 'Neon read-back health', 'warn',
        (rh.count || 0) + ' consecutive failure(s) — last: ' + (rh.message || 'unknown') + (rh.at ? ' at ' + rh.at : ''),
        'Neon DQE reads are silently falling back to the sheet — sustained outage serves aging data (Operator State #19).');
    }
  } catch (e) { add('neon', 'read-health', 'Neon read-back health', 'warn', 'probe failed', String(e && e.message || e)); }

  // SIG-8: per-call reads Neon was reached for and did not answer (NeonRead.gs).
  try {
    var pcv = perCallReadVerdict_(props.getProperty(PERCALL_READ_FAILS_PROP_), Date.now());
    if (!neonConfigured) add('neon', 'percall-read', 'Per-call reads (timed out or failed)', 'muted', 'n/a (Neon unconfigured)');
    else add('neon', 'percall-read', 'Per-call reads (timed out or failed)', pcv.status, pcv.value, pcv.hint);
  } catch (e) { add('neon', 'percall-read', 'Per-call reads (timed out or failed)', 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- the LIVE-Neon probes on ONE shared connection (the part=neon pass, R21). */
function healthNeonLiveRows_(add, ctx) {
  var neonConfigured = ctx.neonConfigured;
  // Both mirror-health probes (DQE + QCD) share ONE Neon connection so the
  // page pays at most a single free-tier cold-start, not one handshake per
  // probe. Opened here, threaded into both compute*MirrorHealth_(conn), closed
  // in the finally. An explicit null (Neon configured but unreachable) tells
  // each helper to report 'error' WITHOUT re-attempting its own connection.
  // R21: this block is the ONLY live-Neon payer on the page -- it is what
  // part='neon' isolates so the rest can paint without waiting for a cold start.
  var sharedNeonConn = null;
  if (neonConfigured && typeof getDashboardNeonConn_ === 'function') {
    try { sharedNeonConn = getDashboardNeonConn_(); } catch (e) { sharedNeonConn = null; }
  }
  try {
    var renderMirror = function (key, label, mh, upsertHint) {
      if (mh.status === 'ok') {
        add('neon', key, label, 'ok',
          'neon max ' + (mh.neonMax || '?') + (mh.sheetMax ? (' vs sheet ' + mh.sheetMax) : ''));
      } else if (mh.status === 'behind') {
        add('neon', key, label, 'warn',
          'behind by ' + mh.gapDays + ' day(s) (neon ' + mh.neonMax + ' < sheet ' + mh.sheetMax + ')',
          upsertHint);
      } else {
        add('neon', key, label, 'warn', mh.status,
          'Could not read the mirror max date — check Neon reachability.');
      }
    };
    try {
      if (neonConfigured) {
        renderMirror('mirror-health', 'DQE→Neon mirror',
          computeNeonMirrorHealth_(sharedNeonConn),
          'Re-import the missing date(s) or run backfillDQEHistoryUpsert() (Operator State #19).');
      } else {
        add('neon', 'mirror-health', 'DQE→Neon mirror', 'muted', 'n/a (Neon unconfigured)');
      }
    } catch (e) { add('neon', 'mirror-health', 'DQE→Neon mirror', 'warn', 'probe failed', String(e && e.message || e)); }
    try {
      if (neonConfigured && typeof computeQcdMirrorHealth_ === 'function') {
        renderMirror('qcd-mirror-health', 'QCD→Neon mirror',
          computeQcdMirrorHealth_(sharedNeonConn),
          'Re-import the missing date(s) — writeQCDRowsToNeon is authoritative per-date.');
      } else if (neonConfigured) {
        add('neon', 'qcd-mirror-health', 'QCD→Neon mirror', 'muted', 'n/a (probe unavailable)');
      } else {
        add('neon', 'qcd-mirror-health', 'QCD→Neon mirror', 'muted', 'n/a (Neon unconfigured)');
      }
    } catch (e) { add('neon', 'qcd-mirror-health', 'QCD→Neon mirror', 'warn', 'probe failed', String(e && e.message || e)); }
    // E1 (neon half): which SURVIVING Call_Legs dates the two no-sheet-primary
    // tables are missing. Every date listed here becomes PERMANENTLY
    // unrecoverable on its lastDay -- there is no other source once the sheet
    // prunes. Rides the shared connection (R21: this block is the page's only
    // live-Neon payer). An unreachable Neon cannot answer "which dates", so it
    // warns with the outage playbook instead of guessing.
    try {
      if (neonConfigured && typeof ncRetentionRisk_ === 'function'
          && typeof ncCallLegsHorizon_ === 'function') {
        var rrHz = ncCallLegsHorizon_();   // BRS-8: the CDR Import workbook
        var rrLegs = rrHz.dates;
        if (rrHz.state !== 'ok') {
          add('neon', 'retention-risk', 'Per-call tables vs retention window', 'warn',
            'not checked — the Call_Legs tabs could not be read',
            'See the "Call_Legs retention horizon" row: '
            + (rrHz.state === 'unset' ? 'CDR_IMPORT_SS_ID is not set' : 'the CDR Import workbook could not be opened')
            + ', so which surviving dates Neon is missing is unknown.');
        } else if (!rrLegs.length) {
          add('neon', 'retention-risk', 'Per-call tables vs retention window', 'muted',
            'no surviving Call_Legs sheets to check');
        } else if (!sharedNeonConn) {
          add('neon', 'retention-risk', 'Per-call tables vs retention window', 'warn',
            'Neon unreachable — cannot tell which surviving dates are unmirrored',
            'If the outage outlasts the horizon (oldest surviving sheet: ' + rrLegs[0]
            + '), run backfillInboundCalls + backfillOutboundCalls (cdr-import editor) '
            + 'the moment Neon returns — dates whose sheet prunes first are gone for good.');
        } else {
          var risk = ncRetentionRisk_(sharedNeonConn, rrLegs, function (iso) {
            try { return (typeof isCompanyHoliday_ === 'function') && isCompanyHoliday_(iso); }
            catch (e) { return false; }
          });
          var atRisk = [];
          var notes = [];
          var probeErrors = [];   // OD-2: a table that could not be checked is not "mirrored"
          (risk.tables || []).forEach(function (t) {
            if (t.missingTable) { notes.push(t.table + ': table not created yet'); return; }
            if (t.error) { probeErrors.push(t.table + ': ' + t.error); return; }
            t.atRisk.forEach(function (a) { atRisk.push(t.table + ' ' + a.date + ' (until ~' + a.lastDay + ')'); });
          });
          if (!atRisk.length && probeErrors.length) {
            // OD-2 (broad-scan 2026-09-17): a statement timeout on a cold
            // compute used to render "ok -- every surviving date is mirrored
            // (inbound_calls: <error>)" -- green for a check that checked
            // nothing, inside the 14-day window the row exists to guard.
            add('neon', 'retention-risk', 'Per-call tables vs retention window', 'warn',
              'could not check ' + probeErrors.length + ' table(s): ' + probeErrors.join('; '),
              'The retention check itself failed for these tables, so "mirrored" is unknown. '
              + 'Re-open the page (a cold Neon compute usually answers the second time); if it '
              + 'persists, run runNeonCoverageCheck from the editor.'
              + (notes.length ? ' Also: ' + notes.join('; ') + '.' : ''));
          } else if (atRisk.length) {
            add('neon', 'retention-risk', 'Per-call tables vs retention window', 'warn',
              atRisk.length + ' surviving date(s) unmirrored: '
              + atRisk.slice(0, 6).join(', ') + (atRisk.length > 6 ? ' …' : ''),
              'Run backfillInboundCalls / backfillOutboundCalls (cdr-import editor) '
              + 'BEFORE the listed last day — when the date\'s Call_Legs sheet prunes '
              + 'there is no other source (Operator State #40/#43).'
              + (probeErrors.length ? ' Could not check: ' + probeErrors.join('; ') + '.' : '')
              + (notes.length ? ' Also: ' + notes.join('; ') + '.' : ''));
          } else {
            add('neon', 'retention-risk', 'Per-call tables vs retention window', 'ok',
              'every surviving Call_Legs date is mirrored'
              + (notes.length ? ' (' + notes.join('; ') + ')' : ''));
          }
        }
      }
    } catch (e) { add('neon', 'retention-risk', 'Per-call tables vs retention window', 'warn', 'probe failed', String(e && e.message || e)); }
    // G3 (cycle 261 E1): the per-call stores lined up against EACH OTHER, per
    // workday, over the last HEALTH_PERCALL_LEDGER_DAYS_ ending at the latest
    // DQE date (so a morning before the import is not a gap). Rides the shared
    // connection (R21).
    try {
      if (neonConfigured && typeof ncPerCallLedger_ === 'function') {
        if (!sharedNeonConn) {
          add('neon', 'percall-ledger', 'Per-call stores, day by day', 'muted',
            'Neon unreachable — not measured this load');
        } else {
          var plTo = getLatestDataDate();
          if (!plTo) {
            add('neon', 'percall-ledger', 'Per-call stores, day by day', 'muted', 'no DQE date to anchor the window');
          } else {
            var plFrom = healthIsoMinusDays_(plTo, HEALTH_PERCALL_LEDGER_DAYS_ - 1);
            var pl = ncPerCallLedgerRow_(ncPerCallLedger_(sharedNeonConn, plFrom, plTo, function (iso) {
              try { return (typeof isCompanyHoliday_ === 'function') && isCompanyHoliday_(iso); } catch (e) { return false; }
            }), plFrom, plTo);
            add('neon', 'percall-ledger', 'Per-call stores, day by day', pl.status, pl.value, pl.hint);
          }
        }
      }
    } catch (e) { add('neon', 'percall-ledger', 'Per-call stores, day by day', 'warn', 'probe failed', String(e && e.message || e)); }
    // CNH-2 (cycle 262 Batch 2, scan F3): stored rows that still hold a caller's
    // own number where the dialed line belongs -- the DID-5 repair (#104) is a
    // manual one-time step and left no trace of having run. Rides the shared
    // connection (R21); counts and dates only, never a number.
    try {
      if (neonConfigured) {
        if (!sharedNeonConn) {
          add('neon', 'dialin-party', HEALTH_DIALIN_LABEL_, 'muted', 'Neon unreachable — not measured this load');
        } else {
          var dv = healthDialInPartyVerdict_(healthDialInPartyProbe_(sharedNeonConn));
          add('neon', 'dialin-party', HEALTH_DIALIN_LABEL_, dv.status, dv.value, dv.hint);
        }
      }
    } catch (e) { add('neon', 'dialin-party', HEALTH_DIALIN_LABEL_, 'warn', 'probe failed', String(e && e.message || e)); }
    // Storage by table (roadmap parallel track): the THIRD capacity row. The
    // egress gauge counts what we read; this one measures what we STORE --
    // the figure that reached 89% of the free tier twice with nothing on this
    // page moving. One round trip on the shared connection (R21). Unreachable
    // Neon renders MUTED, not warn: the mirror + retention-risk rows above
    // already warn for that outage, and a third warn for one cause is noise.
    // The verdict is pure (NeonRetention.gs::neonStorageVerdict_) -- the cap
    // comes from NEON_STORAGE_CAP_MB and is informational when unset.
    try {
      if (neonConfigured && typeof neonStorageByTable_ === 'function'
          && typeof neonStorageVerdict_ === 'function') {
        if (!sharedNeonConn) {
          add('neon', 'neon-storage', 'Neon storage by table', 'muted',
            'Neon unreachable — not measured this load');
        } else {
          var stv = neonStorageVerdict_(neonStorageByTable_(sharedNeonConn),
            Number(PropertiesService.getScriptProperties().getProperty('NEON_STORAGE_CAP_MB') || 0) || 0);
          add('neon', 'neon-storage', 'Neon storage by table', stv.status, stv.value, stv.hint);
        }
      }
    } catch (e) { add('neon', 'neon-storage', 'Neon storage by table', 'warn', 'probe failed', String(e && e.message || e)); }
    // ESC-DDL / ESC-U1 (reflect 207-211): did the escalations linked-copy
    // migration land? escEnsureTable_ adds it best-effort, and every verb now
    // reads it -- a silent failure there would break the whole write path.
    // One read on the shared connection (R21); the verdict is pure.
    try {
      if (neonConfigured && typeof escSchemaRead_ === 'function' && typeof escSchemaVerdict_ === 'function') {
        if (!sharedNeonConn) {
          add('neon', 'esc-schema', 'Escalations schema', 'muted', 'Neon unreachable — not checked this load');
        } else {
          var esv = escSchemaVerdict_(escSchemaRead_(sharedNeonConn));
          add('neon', 'esc-schema', 'Escalations schema', esv.status, esv.value, esv.hint);
        }
      }
    } catch (e) { add('neon', 'esc-schema', 'Escalations schema', 'warn', 'probe failed', String(e && e.message || e)); }
  } finally {
    if (sharedNeonConn) { try { sharedNeonConn.close(); } catch (ce) {} }
  }
}

/** CH-4: Health section -- trigger-driven services, install readiness, trigger quota (sets ctx.installed). */
function healthTriggerRows_(add, ctx) {
  var props = ctx.props;
  // ── Trigger-driven services (THIS project) ──────────────────────────
  try {
    var installed = ctx.installed = {};
    var trig = ScriptApp.getProjectTriggers();
    for (var i = 0; i < trig.length; i++) installed[trig[i].getHandlerFunction()] = true;
    // Batch 3: an engine can be ARMED two ways, and they can disagree. Eight of
    // them (DOC-15: every svc() row below that passes a flagProp) gate their handler BODY on an `*_ENABLED` Script Property, so a
    // trigger that is installed while the flag is off fires on schedule and
    // returns immediately -- the page said "installed", the operator believed
    // it was armed, and it did nothing. That mismatch is invisible today and is
    // exactly the Operator-Only State Gap bug shape. `flagProp` opts a row into
    // the reconciliation; engines with no flag (alerts, digests, cache warm,
    // backup) pass nothing and behave as before.
    var readiness = { armed: 0, attention: 0 };
    // EN-1: the recorded installer of each editor-run engine, and who THIS page
    // runs as (the deployer) -- a trigger owned by another account is invisible
    // to getProjectTriggers() here.
    var installers = (typeof readTriggerInstallers_ === 'function') ? readTriggerInstallers_() : {};
    var me = '';
    try { me = String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (eMe) { me = ''; }
    var svc = function (key, label, fns, required, offHint, flagProp) {
      var on = fns.some(function (f) { return !!installed[f]; });
      var missing = fns.filter(function (f) { return !installed[f]; });
      var complete = on && !missing.length;
      var flagOn = flagProp ? (String(props.getProperty(flagProp) || '') === 'true') : null;

      var status, value, hint;
      var foreign = fns.filter(function (f) {
        var by = String(installers[f] || '').toLowerCase();
        return by && me && by !== me && by !== '(unknown)';
      });
      if (foreign.length) {
        // EN-1: the trigger belongs to another account -- this page cannot see
        // it (so it would read "NO trigger installed") and the deployer cannot
        // remove it, so a reinstall here would run the engine TWICE.
        status = 'warn';
        value = 'installed by ' + installers[foreign[0]] + ' -- another account, so it is not visible or removable from here';
        hint = 'Have ' + installers[foreign[0]] + ' run the matching uninstall from the editor, then reinstall '
          + 'as ' + (me || 'the deployer') + ', so one account owns every trigger (Operator State #8).';
      } else if (complete && flagOn === false) {
        // The silent-inert case: scheduled, but every run is a no-op.
        status = 'warn';
        value = 'installed but DISABLED (' + flagProp + ' is not "true") — every run is a no-op';
        hint = 'Set ' + flagProp + '=true, or uninstall the trigger so the page stops implying it is armed.';
      } else if (!complete && flagOn === true) {
        // The opposite mismatch: flagged on, nothing to fire it.
        status = 'warn';
        value = (on ? ('partial — missing ' + missing.join(', ')) : 'NO trigger installed')
          + ' but ' + flagProp + '=true — it never runs';
        hint = offHint || ('Install the trigger, or clear ' + flagProp + '.');
      } else {
        status = complete ? 'ok' : (required ? 'warn' : 'muted');
        value = complete ? ('installed' + (flagOn === true ? ' + enabled' : ''))
          : (on ? ('partial — missing ' + missing.join(', ')) : 'not installed');
        hint = complete ? '' : offHint;
      }
      if (status === 'warn') readiness.attention++;
      else if (status === 'ok') readiness.armed++;
      add('triggers', key, label, status, value, hint);
    };
    svc('trg-alerts',  'Daily alerts trigger',  ['runDailyAlerts_'], true,
      'Alerts only fire on manual Send without it — install from the Alerts modal (Operator State #8).');
    svc('trg-digests', 'Digest triggers (daily/weekly/monthly)',
      ['runDailyDigests_', 'runWeeklyDigests_', 'runMonthlyDigests_'], true,
      'Digest Config rows have no effect without them — install from the Alerts modal (Operator State #8).');
    svc('trg-warm',    'Report cache warming',  ['warmReportCaches_'], false,
      'Optional: pre-warms Overview / summaries / all-dept report / Insights after ingest (Operator State #21).');
    svc('trg-keepwarm','Neon keep-warm',        ['keepNeonWarm_'], false,
      'Optional; only matters once DQE_READ_SOURCE=neon (Operator State #20).',
      'NEON_KEEPWARM_ENABLED');
    svc('trg-watchdog','Ingest-failure watchdog', ['runIngestWatchdog_'], false,
      'Optional: emails admins when no fresh DQE build lands (Operator State #23).',
      'INGEST_WATCHDOG_ENABLED');
    svc('trg-pipewatch','Pipeline-failure watchdog', ['runPipelineWatch_'], false,
      'Optional: emails admins when a Pipeline Health failure row is logged — enable via installPipelineWatchTrigger().',
      'PIPELINE_WATCH_ENABLED');
    svc('trg-backup',  'Neon backup (escalations / inbound_calls)', ['runNeonBackup_'], false,
      'Optional but recommended: these tables have NO sheet fallback — install via installNeonBackupTrigger().');
    // O-5: the queue-report poller was the one trigger-driven engine this
    // inventory missed -- a deleted trigger was invisible on the page that
    // claims to replace the operator checklist.
    svc('trg-queuereport', 'Daily Call Queue Report email', ['runDailyQueueReport_'], false,
      'Optional: emails the all-dept queue report to subscribers each weekday morning (Operator State #31).',
      'QUEUE_REPORT_ENABLED');
    // R18d: the DQE-silence cross-check born from the Field Ops Power blind
    // spot -- queue taking calls, zero agent rows, nothing anywhere to notice.
    svc('trg-dqesilence', 'DQE-silence watchdog (queue active, agents dark)', ['runDqeSilenceWatch_'], false,
      'Optional but recommended: emails admins when a mapped queue shows QCD volume while ZERO DQE rows match the dept roster — the silent failure shape that cost Field Ops Power two months of agent history (Operator State #44). Enable via installDqeSilenceWatchTrigger().',
      'DQE_SILENCE_WATCH_ENABLED');
    // R25b: the sheet-coverage check on a weekly schedule. Registered WITH
    // its flagProp so an installed-but-disabled trigger is flagged rather
    // than reported as armed (the install-readiness rule).
    svc('trg-sheetcoverage', 'Sheet coverage check (weekly interior-gap scan)',
      ['runSheetCoverageWeekly_'], false,
      'Optional but recommended: finds business days with ZERO rows in a dashboard-read '
      + 'historical sheet -- the interior gap freshness/staleness signals structurally cannot '
      + 'see (Operator State #52). Emails admins only on a finding. Enable via '
      + 'installSheetCoverageTrigger().',
      'SHEET_COVERAGE_ENABLED');
    // R27: the Neon retention prune -- the storage-cap control. Registered
    // WITH its flag so installed-but-disabled is flagged, not reported armed.
    svc('trg-neonretention', 'Neon retention prune (weekly storage-cap control)',
      ['runNeonRetentionWeekly_'], false,
      'Recommended: nulls per-call journeys past 90d, drops per-call rows past 400d and '
      + 'dqe/qcd mirror rows past 25 months (OD-4) so the free-tier 0.5 GB cap is never reached '
      + '(Operator State #57). The per-call steps wait on a clean Neon backup in the last 15 days (ENG-2). '
      + 'Enable via installNeonRetentionTrigger().',
      'NEON_RETENTION_ENABLED');
    // F-e: the coaching delivery engine (weekly email + worklist upsert).
    // Admin-only while dark (owner ruling): emails go to getAdminEmails_().
    svc('trg-coaching', 'Coaching delivery (weekly flags → email + worklist)', ['runCoachingDelivery_'], false,
      'Optional; dark until released. Emails admins when NEW coaching flags appear and maintains the coaching worklist (Admin ▾ → Coaching). Enable via installCoachingDeliveryTrigger().',
      'COACHING_DELIVERY_ENABLED');
    // Batch 3: ONE verdict line so the answer to "is this install armed?" is a
    // row, not an exercise in reading fifteen. Counts the engine rows above --
    // `attention` is any row this section flagged warn (missing-but-required,
    // partial, or a flag/trigger mismatch).
    add('triggers', 'trg-readiness', 'Install readiness (engines)',
      readiness.attention ? 'warn' : 'ok',
      readiness.armed + ' armed, ' + readiness.attention + ' need attention',
      readiness.attention
        ? 'Each flagged row above says what to do. A row reading "installed but DISABLED" is the '
          + 'dangerous one -- it looks scheduled and does nothing.'
        : '');
    // H3 (ported from team-tools' trigger-quota pre-flight): Apps Script caps
    // installable triggers at 20 per user per script and REFUSES the 21st
    // with a bare exception -- team-tools fell off that cliff on 2026-09-11.
    // This project has fifteen newTrigger sites across its engines, so the
    // count is worth a row; warn with three of headroom, since an install
    // that fails is discovered only by the operator reading the throw.
    add('triggers', 'trg-quota', 'Trigger quota (20 per script)',
      trig.length >= TRIGGER_QUOTA_WARN_AT_ ? 'warn' : 'ok',
      trig.length + ' of ' + TRIGGER_QUOTA_ + ' installed',
      trig.length >= TRIGGER_QUOTA_WARN_AT_
        ? 'The platform refuses the 21st trigger with an exception at install time. Uninstall an '
          + 'optional engine or fold engines onto one dispatcher trigger before installing another.'
        : '');
  } catch (e) { add('triggers', 'trg-probe', 'Trigger inventory', 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- last outcome of each engine (reads ctx.installed). */
function healthOutcomeRows_(add, ctx) {
  var props = ctx.props;
  // Last outcomes of the optional services (property-backed, cheap).
  try {
    // O-4: each row also names its trigger HANDLER, the engine's `*_ENABLED`
    // flag (if any) and the longest gap a live engine may leave between
    // outcomes. An `*_LAST` older than that while the trigger is installed and
    // the flag is on means runs are happening but never RECORD -- the
    // signature of a run killed at the 6-minute ceiling (the kill skips
    // catch/finally, so the previous "ok" stayed green indefinitely). The
    // allowances absorb weekends + a holiday Monday for daily engines and a
    // missed week for weekly ones; window-gated (keep-warm) and editor-run
    // (smoke, coverage) engines carry no age.
    var DAY_ = 86400000;
    var outcomes = [
      // O-5 (broad-scan 2026-09-17): the two REQUIRED engines had no outcome
      // row at all -- a daily alerts run throwing every morning, or a digest
      // cadence sending nothing, was invisible on the page CLAUDE.md calls the
      // single trustworthy signal. Alerts: 'ok <date>: …' / 'FAILED-PARTIAL …'
      // / 'FAILED (threw) …' (Alerts.gs). Digests: per cadence, the result
      // string carries its own timestamp (no *_LAST prop), 'ok …' /
      // 'FAILED-ALL …' / 'NO-SUBSCRIBERS …' / 'SKIPPED-LOCK …'.
      ['out-alerts',   'Daily alerts — last run',     'ALERTS_LAST',        'ALERTS_LAST_RESULT',        'runDailyAlerts_', null, 4 * DAY_, 'ALERTS_STARTED'],
      // ENG-5 (broad-scan 2026-09-23): digests + the queue report now write a
      // *_LAST timestamp beside every outcome and a *_STARTED stamp when a send
      // begins (8th column), so a killed send reads INTERRUPTED and a silent
      // cadence goes STALE instead of the previous run's "ok" staying green.
      ['out-digest-daily',   'Daily digest — last outcome',   'DIGEST_LAST_daily',   'DIGEST_LAST_RESULT_daily',   'runDailyDigests_',   null, 4 * DAY_,  'DIGEST_STARTED_daily'],
      ['out-digest-weekly',  'Weekly digest — last outcome',  'DIGEST_LAST_weekly',  'DIGEST_LAST_RESULT_weekly',  'runWeeklyDigests_',  null, 9 * DAY_,  'DIGEST_STARTED_weekly'],
      ['out-digest-monthly', 'Monthly digest — last outcome', 'DIGEST_LAST_monthly', 'DIGEST_LAST_RESULT_monthly', 'runMonthlyDigests_', null, 35 * DAY_, 'DIGEST_STARTED_monthly'],
      ['out-warm',     'Cache warm — last outcome',   'CACHE_WARM_LAST',    'CACHE_WARM_LAST_RESULT',    'warmReportCaches_', null, 4 * DAY_],
      ['out-keepwarm', 'Keep-warm — last ping',       'NEON_KEEPWARM_LAST', 'NEON_KEEPWARM_LAST_RESULT', 'keepNeonWarm_', 'NEON_KEEPWARM_ENABLED', null],
      ['out-backup',   'Neon backup — last run',      'NEON_BACKUP_LAST',   'NEON_BACKUP_LAST_RESULT',   'runNeonBackup_', null, 9 * DAY_],
      ['out-pipewatch','Pipeline watch — last run',   'PIPELINE_WATCH_LAST','PIPELINE_WATCH_LAST_RESULT','runPipelineWatch_', 'PIPELINE_WATCH_ENABLED', 4 * DAY_],
      // O-7: the ingest-failure watchdog was the one flag-gated engine with
      // no outcome row; it now records every assessed run (incl. INCONCLUSIVE).
      ['out-ingestwatch', 'Ingest watchdog — last run', 'INGEST_WATCHDOG_LAST', 'INGEST_WATCHDOG_LAST_RESULT', 'runIngestWatchdog_', 'INGEST_WATCHDOG_ENABLED', 4 * DAY_],
      // O-5: queue-report outcome (this engine has no *_LAST timestamp prop;
      // the result string carries its own timestamp). MISSED / FAILED-ALL
      // outcomes trip the OPS-8 classifier's bad-word match, as intended.
      // O-14 said no QUEUE_REPORT_LAST existed; ENG-5 now writes it (and
      // QUEUE_REPORT_STARTED) through queueReportRecordResult_.
      ['out-queuereport', 'Queue report — last outcome', 'QUEUE_REPORT_LAST', 'QUEUE_REPORT_LAST_RESULT', 'runDailyQueueReport_', 'QUEUE_REPORT_ENABLED', 4 * DAY_, 'QUEUE_REPORT_STARTED'],
      // Live smoke harness (SmokeCheck.gs, editor-run): result string is
      // OPS-8 prefix-coded ('ok N/N ...' / 'FAILED k/N ...').
      ['out-smoke', 'Live smoke — last run', 'SMOKE_LAST', 'SMOKE_LAST_RESULT', null, null, null],
      // R7 (G-2): Neon coverage check (NeonCoverage.gs, editor-run):
      // 'ok clean ...' / 'GAPS n finding(s) ...' / 'FAILED...' / 'skipped...'.
      ['out-coverage', 'Neon coverage — last check', 'NEON_COVERAGE_LAST', 'NEON_COVERAGE_LAST_RESULT', null, null, null],
      // R25: Sheet coverage (SheetCoverage.gs, editor-run) -- the sheet-side
      // twin: a business day with ZERO rows in a dashboard-read historical
      // sheet, which the Neon check structurally cannot see (it compares the
      // two sides, so a date missing from BOTH yields no finding).
      // 'CLEAN no missing business days ...' / 'GAPS n finding(s) ...' / 'FAILED...'.
      ['out-sheetcoverage', 'Sheet coverage — last check', 'SHEET_COVERAGE_LAST', 'SHEET_COVERAGE_LAST_RESULT', 'runSheetCoverageWeekly_', 'SHEET_COVERAGE_ENABLED', 9 * DAY_],
      // R18d: 'ok ...' / 'SILENT n dept(s) ...' / 'INCONCLUSIVE ...' (O-7) / 'ERROR: ...'.
      ['out-dqesilence', 'DQE silence — last check', 'DQE_SILENCE_WATCH_LAST', 'DQE_SILENCE_WATCH_LAST_RESULT', 'runDqeSilenceWatch_', 'DQE_SILENCE_WATCH_ENABLED', 4 * DAY_],
      // F-e: 'ok N new, M continuing ...' / 'skipped (...)' / 'ERROR: ...'.
      // A skip here is a genuine attention state (flags unavailable or Neon
      // down = no worklist upkeep), so the bad-word match is correct for it.
      // SF-4: + the START stamp -- a killed run records nothing, so a START newer than LAST reads INTERRUPTED.
      ['out-coaching', 'Coaching delivery — last run', 'COACHING_DELIVERY_LAST', 'COACHING_DELIVERY_LAST_RESULT', 'runCoachingDelivery_', 'COACHING_DELIVERY_ENABLED', 9 * DAY_, 'COACHING_DELIVERY_STARTED'],
      // R27: 'ok pruned N row(s) ...' (a budget-hit backlog is still ok --
      // it continues next run) / 'FAILED n step(s) threw ...' / 'skipped (...)'.
      ['out-neonretention', 'Neon retention — last prune', 'NEON_RETENTION_LAST', 'NEON_RETENTION_LAST_RESULT', 'runNeonRetentionWeekly_', 'NEON_RETENTION_ENABLED', 9 * DAY_],
    ];
    var installedMap = (typeof ctx.installed === 'object' && ctx.installed) ? ctx.installed : {};
    for (var o = 0; o < outcomes.length; o++) {
      var at = outcomes[o][2] ? props.getProperty(outcomes[o][2]) : '';
      var res = props.getProperty(outcomes[o][3]);
      if (!at && !res) { add('triggers', outcomes[o][0], outcomes[o][1], 'muted', 'never run'); continue; }
      // OPS-8: outcome strings are prefix-coded -- an "ok (...)" result is
      // healthy even when its detail mentions designed-normal partial work
      // (CacheWarm's "ok (12 warmed, 3 insights skipped on budget)").
      // Substring-matching "skipped" inside an ok result painted the row
      // amber every budget-limited day, training the admin to ignore the
      // SAME row that carries the genuinely-bad "skipped (no latest
      // date)" / "FAILED" outcomes.
      // O-5: the queue report's not-sent outcome leads with "MISSED <iso>" --
      // none of the substring bad-words match it, so classify by prefix too.
      // R7 (G-2): likewise the coverage check's findings outcome ("GAPS n ...").
      // O-9: and "NO-SUBSCRIBERS <iso> ..." -- the queue report ran with an
      // empty recipient list. It reads like a clean run and is the exact state
      // an admin lands in by installing the trigger without subscribing.
      // R18d: and the silence watchdog's found-something outcome ('SILENT n ...').
      // O-2: and "LATE <iso> ..." -- Round-16 renamed the queue report's
      // window-closed flag from MISSED to LATE (the poller keeps retrying),
      // and the classifier kept keying on MISSED, so a day that had NOT gone
      // out rendered green. A late SEND leads with "Sent ..." and stays green.
      // O-7: and "INCONCLUSIVE ..." -- a watchdog whose SOURCE was unreadable
      // used to write "ok (inconclusive ...)", i.e. green for a check that
      // could not check anything.
      // O-9 (broad-scan 2026-09-17): the classifier is the pure
      // healthOutcomeIsBad_ below -- ONE table-driven contract instead of a
      // regex that every new prefix had to be patched into by hand.
      var bad = healthOutcomeIsBad_(res);
      // O-4: a live engine whose last RECORDED outcome is older than its
      // allowance. Only when the trigger is installed and (if flag-gated) the
      // flag is on -- a disabled engine is already reported by its svc row.
      var stale = '';
      var fn = outcomes[o][4], flag = outcomes[o][5], maxAge = outcomes[o][6];
      if (!bad && fn && maxAge && at && installedMap[fn]
          && (!flag || String(props.getProperty(flag) || '') === 'true')) {
        var ageMs = healthAgeMs_(at, Date.now());
        // O-9: the daily allowance (4 d) is exactly Fri -> Tue; a company
        // holiday inside the gap (a Monday holiday) is one more non-run day,
        // so credit it -- the weekday-only engines skip holidays by design.
        maxAge += healthHolidayCreditMs_(at, Date.now());
        if (ageMs != null && ageMs > maxAge) {
          stale = ' — STALE: last recorded outcome is ' + (Math.round(ageMs / DAY_ * 10) / 10)
            + ' day(s) old but the trigger is armed. Runs that never record an outcome are '
            + 'the signature of the 6-minute kill (it skips catch/finally) — check the '
            + 'Executions log for this handler (O-4).';
        }
      }
      // ENG-5: a send that STARTED after the last recorded outcome and is
      // older than any real send takes is a run killed mid-send -- the
      // recipients before the kill got theirs, the rest did not, and the
      // previous outcome still reads "ok". Independent of the trigger check:
      // a manual run killed the same way is just as incomplete.
      var interrupted = '';
      var startedProp = outcomes[o][7];
      if (startedProp) {
        var startedAt = props.getProperty(startedProp);
        var sAge = startedAt ? healthAgeMs_(startedAt, Date.now()) : null;
        var lastAge = at ? healthAgeMs_(at, Date.now()) : null;
        if (sAge != null && sAge > HEALTH_SEND_INTERRUPTED_MS_ && (lastAge == null || sAge < lastAge)) {
          interrupted = ' — INTERRUPTED: a send started ' + startedAt + ' and never recorded an '
            + 'outcome (the 6-minute kill skips catch/finally, so some recipients may not have '
            + 'received it). Check the Executions log for this handler (ENG-5).';
        }
      }
      // B2/ENG-1: a DEFERRED that never resolved -- see HEALTH_DEFERRED_MAX_MS_.
      var lostRetry = '';
      if (!bad && /^DEFERRED\b/.test(String(res || '')) && at) {
        var dAge = healthAgeMs_(at, Date.now());
        if (dAge != null && dAge > HEALTH_DEFERRED_MAX_MS_) {
          lostRetry = ' — RETRY LOST: deferred ' + (Math.round(dAge / 360000) / 10) + ' h ago and no later outcome '
            + 'was recorded, so the one-shot retry never ran (or was deleted). That day\'s sends will not happen '
            + 'on their own -- send them by hand (Alerts modal / Digests) and check the Executions log (ENG-1).';
        }
      }
      // WKE-1: a run HELD over a weekend / holiday whose day has passed.
      var heldM = !bad && /^HELD\b.* on (\d{4}-\d{2}-\d{2})/.exec(String(res || ''));
      if (heldM && Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd') > heldM[1]) {
        lostRetry = ' — HELD RUN LOST: it was due ' + heldM[1] + ' and no later outcome was recorded. '
          + 'Send it by hand and check the Executions log (WKE-1).';
      }
      // ENG-6: a digest cadence with no subscribers ('IDLE ...') is
      // informational -- muted, not amber, unless something else is wrong.
      var idle = !bad && /^IDLE\b/.test(String(res || ''));
      add('triggers', outcomes[o][0], outcomes[o][1],
        (bad || stale || interrupted || lostRetry) ? 'warn' : (idle ? 'muted' : 'ok'),
        (res || '') + (at ? (' @ ' + at) : '') + stale + interrupted + lostRetry);
    }
  } catch (e) { add('triggers', 'out-probe', 'Service outcomes', 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- deleted escalations still in the backups (ESC-D8). */
function healthBackupScrubRow_(add, ctx) {
  var props = ctx.props;
  // ESC-D8: deleted escalations still waiting to be scrubbed out of the Neon
  // backups (NeonBackup.gs). The queue is written only by a delete whose scrub
  // could not finish, so an empty one is the normal state.
  try {
    var scrubQ = null;
    try { scrubQ = JSON.parse(props.getProperty('NEON_BACKUP_SCRUB_PENDING') || 'null'); } catch (eq) { scrubQ = { ids: [], lastError: 'unreadable queue' }; }
    var scrubIds = (scrubQ && Array.isArray(scrubQ.ids)) ? scrubQ.ids.length : 0;
    var scrubDropped = (scrubQ && scrubQ.dropped) || 0;
    if (!scrubIds && !scrubDropped) {
      add('triggers', 'backup-scrub', 'Deleted escalations in backups', 'ok', 'none waiting');
    } else {
      add('triggers', 'backup-scrub', 'Deleted escalations in backups', 'warn',
        scrubIds + ' deleted escalation(s) still in the backups'
          + (scrubQ.since ? ' since ' + scrubQ.since : '')
          + (scrubDropped ? '; ' + scrubDropped + ' more could not be queued (queue full)' : '')
          + (scrubQ.lastError ? ' — last attempt: ' + scrubQ.lastError : ''),
        'The next Neon backup run retries; runNeonBackupScrubNow() (editor) retries now. A closed month '
          + 'not yet finalized waits for the backup run. "Queue full" ids must be removed from the backup '
          + 'files by hand (Operator State #28).');
    }
  } catch (e) { add('triggers', 'backup-scrub', 'Deleted escalations in backups', 'muted', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- the client-error beacon window. */
function healthBeaconRow_(add) {
  // O-11: the client-error beacon's window state (CacheService-only, like the
  // presence map). A reached cap is a real signal -- errors are being
  // suppressed, not absent.
  try {
    var beaconCache = CacheService.getScriptCache();
    var beaconCount = parseInt(beaconCache.get('cissue:count') || '0', 10) || 0;
    var beaconCapAt = beaconCache.get('cissue:capat') || '';
    add('usage', 'client-beacon', 'Client-error beacon (6 h window)',
      beaconCapAt ? 'warn' : 'ok',
      beaconCapAt
        ? ('CAP REACHED at ' + beaconCapAt + ' — new client errors are logged but not emailed until the window expires')
        : (beaconCount + ' of ' + CLIENT_ISSUE_WINDOW_CAP_ + ' emails used'),
      beaconCapAt ? 'A burst this size is usually one broken deploy; read the Executions log (reportClientIssue) for the tail.' : '');
  } catch (e) { add('usage', 'client-beacon', 'Client-error beacon (6 h window)', 'muted', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- required Script Properties, holidays, published standards, EMAIL_BCC. */
function healthConfigRows_(add, ctx) {
  var props = ctx.props;
  // ── Script Properties presence ──────────────────────────────────────
  try {
    var propSpecs = [
      ['DASHBOARD_URL',    true,  'Alert-email links + "Open in new tab" buttons hide without it (Operator State #7).'],
      ['ADMIN_EMAILS',     true,  'Falls back to the ADMIN_EMAILS_FALLBACK constant — editing admins then needs a redeploy (Operator State #13).'],
      ['HMAC_SECRET',      true,  'Caller Lookup + phone-hash mirrors degrade without it (Operator State #17).'],
      ['COMPANY_HOLIDAYS', false, 'Optional FALLBACK since H1: the `Company Holidays` sheet is the primary holiday source; the property is consulted only while that sheet has no active row (Operator State #27).'],
      ['SPREADSHEET_ID',   true,  'REQUIRED — every sheet read fails without it (Operator State: setup).'],
    ];
    for (var p = 0; p < propSpecs.length; p++) {
      var name = propSpecs[p][0];
      var required = propSpecs[p][1];
      var set = !!props.getProperty(name);
      add('config', 'prop-' + name, name, set ? 'ok' : (required ? 'warn' : 'muted'),
        set ? 'set' : 'not set', set ? '' : propSpecs[p][2]);
    }
    // H1: which holiday SOURCE is live. The sheet wins over the property the
    // moment it holds one active range, so a property left set beside a
    // populated sheet is SHADOWED (ignored, never merged) -- the row names
    // that, because a silently-ignored list is the shape that hides a date
    // from the external reader (team-tools) that only sees the sheet.
    try {
      if (typeof getCompanyHolidayRanges_ === 'function') {
        var holRanges = getCompanyHolidayRanges_() || [];
        var holSrc = (typeof companyHolidaySource_ === 'function') ? companyHolidaySource_() : '';
        var holStatus = holRanges.length ? 'ok' : 'muted';
        var holHint = '';
        if (holSrc.indexOf('sheet-shadowed') === 0) {
          holStatus = 'warn';
          holHint = 'The COMPANY_HOLIDAYS Script Property is still set but IGNORED -- the Company Holidays sheet wins. Move any dates the sheet is missing into the sheet, then clear the property (Operator State #27).';
        } else if (holSrc.indexOf('sheet-error') >= 0) {
          holStatus = 'warn';
          holHint = holSrc.indexOf('sheet-copy') === 0
            ? 'The Company Holidays sheet could not be read this request; serving its last-good copy (ENG-8). Transient unless it repeats.'
            : 'The Company Holidays sheet could not be read this request and no last-good copy exists; serving the COMPANY_HOLIDAYS property (or nothing). Transient unless it repeats.';
        } else if (holRanges.length && !holRanges.some(function (r) { return r.to >= Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); })) {
          // WKE-1: every listed holiday is past, so the next one is treated as
          // a working day: alerts, digests and the queue report all go out.
          holStatus = 'warn';
          holHint = 'Every company holiday listed is in the past, so scheduled emails WILL go out on the next one. Add the coming year under Admin -> Holidays & exception days (Operator State #27).';
        } else if (!holRanges.length) {
          holStatus = 'warn';
          holHint = 'No company holidays configured -- every weekday counts as a working day, so scheduled emails go out on holidays too. Add them under Admin -> Holidays & exception days (Operator State #27).';
        }
        add('config', 'company-holidays', 'Company holidays (source)', holStatus,
          holRanges.length + ' range' + (holRanges.length === 1 ? '' : 's') + ' from ' + (holSrc || 'unknown'), holHint);
      }
    } catch (eH) { add('config', 'company-holidays', 'Company holidays (source)', 'warn', 'probe failed', String(eH && eH.message || eH)); }
    // H2: the published display standards vs the live resolution. team-tools
    // reads the SHEET, so a stale sheet means the two apps tint the same
    // answer rate against different numbers -- the drift H2 closed.
    try {
      if (typeof dashboardStandardsStatus_ === 'function') {
        var dsStatus = dashboardStandardsStatus_();
        add('config', 'dashboard-standards', 'Published display standards (Dashboard Standards sheet)',
          dsStatus.status, dsStatus.value, dsStatus.hint);
      }
    } catch (eS) { add('config', 'dashboard-standards', 'Published display standards (Dashboard Standards sheet)', 'warn', 'probe failed', String(eS && eS.message || eS)); }
    // ENG-6: EMAIL_BCC entries sendAppEmail_ drops as malformed. Only rendered
    // when there is something to say -- the default (unset) is the norm.
    try {
      var bccCfg = appEmailBccConfig_();
      if (bccCfg.invalid.length) {
        add('config', 'email-bcc', 'EMAIL_BCC addresses', 'warn',
          bccCfg.invalid.length + ' malformed address(es) ignored: ' + bccCfg.invalid.join(', '),
          (bccCfg.valid.length ? 'Still copying: ' + bccCfg.valid.join(', ') + '. '
            : 'No valid address left -- the default first-admin copy applies. ')
          + 'Fix the EMAIL_BCC Script Property (comma-separated addresses, or none; Operator State #58).');
      }
    } catch (eB) { add('config', 'email-bcc', 'EMAIL_BCC addresses', 'warn', 'probe failed', String(eB && eB.message || eB)); }
  } catch (e) { add('config', 'prop-probe', 'Script Properties', 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- the Script Properties inventory + store usage. */
function healthPropsInventoryRows_(add) {
  // ── All Script Properties (inventory) ───────────────────────────────
  // The settings page renders only the FIRST 50 properties (read-only past
  // that), and this store holds ~90 — so "what is stored, and is it still
  // used?" was unanswerable from the UI. Classifies the LIVE store against
  // Config.gs::PROP_REGISTRY_ (operator config / engine state / tool params);
  // a key resolving to NO group renders as an UNRECOGNIZED warn row — a
  // retired-feature leftover, a manual one-off, or an operator TYPO in a real
  // key's name (surfacing typos is deliberate). VALUES are never included:
  // the store holds NEON_PASS / HMAC_SECRET, and this payload reaches the
  // client — prop-registry.test.js pins the payload value-free. Rendered as
  // a FOLDED section client-side (the 'users' precedent).
  try {
    var invAll = PropertiesService.getScriptProperties().getProperties();
    var invKeys = Object.keys(invAll).sort();
    var invGroups = { operator: [], engine: [], tool: [] };
    var invUnknown = [];
    invKeys.forEach(function (k) {
      var g = propRegistryGroup_(k);
      if (g && invGroups[g]) invGroups[g].push(k); else invUnknown.push(k);
    });
    add('props', 'props-count', 'Stored properties', 'muted',
      invKeys.length + ' stored — ' + invGroups.operator.length + ' operator config · '
        + invGroups.engine.length + ' engine state · ' + invGroups.tool.length
        + ' tool params · ' + invUnknown.length + ' unrecognized',
      'The settings page lists only the first 50 (read-only past that); this is the complete view. '
        + 'Values are omitted on purpose (the store holds NEON_PASS / HMAC_SECRET) — read a single '
        + 'value in the editor via PropertiesService.getScriptProperties().getProperty(key).');
    add('props', 'props-operator', 'Operator config (' + invGroups.operator.length + ')', 'muted',
      invGroups.operator.join(', ') || '(none)',
      'Config a human sets — identity, secrets, switches, engine flags and tunables. See docs/operator-state.md.');
    add('props', 'props-engine', 'Engine state (' + invGroups.engine.length + ')', 'muted',
      invGroups.engine.join(', ') || '(none)',
      'Written by the code itself (outcome stamps, markers, snapshots). Never hand-set; clearing one just re-arms its engine.');
    add('props', 'props-tool', 'Diagnostic tool params (' + invGroups.tool.length + ' set)', 'muted',
      invGroups.tool.join(', ') || '(none — tools self-clear these after a clean run)',
      'Parity/vetting windows. Each tool clears its own after a CLEAN run; ones listed here belong to a round still in progress.');
    // PROPS-1: how full the store is -- in the visible CONFIG section, not
    // the folded inventory, because a full store is an outage, not trivia.
    var psu = propsStoreUsage_(invAll);
    add('config', 'props-store', 'Script Properties storage (500 KB cap)',
      psu.pct >= PROPS_STORE_WARN_PCT_ ? 'warn' : 'ok',
      Math.round(psu.bytes / 1024) + ' KB of ' + Math.round(PROPS_STORE_CAP_BYTES_ / 1024) + ' KB (' + psu.pct + '%)'
        + (psu.top.length ? ' · largest: ' + psu.top.map(function (t) {
            return t.name + ' ' + Math.max(1, Math.round(t.bytes / 1024)) + ' KB';
          }).join(', ') : ''),
      (psu.pct >= PROPS_STORE_WARN_PCT_
        ? 'Near the cap: at 100% EVERY property write in this project fails -- the engines\' outcome '
          + 'stamps, the escalation outage snapshot, sign-in tracking. '
        : '')
      + 'One 500 KB quota for every key. The escalation snapshots (ESC_SNAPSHOT_*, rows + threads) are '
      + 'self-capped at ~48 KB each; an unrecognized key below may be a large leftover worth deleting '
      + '(Operator State #53).');
    invUnknown.forEach(function (k) {
      add('props', 'props-unknown-' + k, k, 'warn',
        'unrecognized (' + String(invAll[k] == null ? '' : invAll[k]).length + ' chars stored)',
        'No current dashboard code reads this key — a retired-feature leftover, a manual one-off, or a typo '
          + 'of a real key. Verify, then delete it in the editor '
          + '(PropertiesService.getScriptProperties().deleteProperty(...)); if it is deliberate, register it '
          + 'in Config.gs PROP_REGISTRY_.');
    });
  } catch (e) { add('props', 'props-count', 'Stored properties', 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- setup()-managed sheets. */
function healthSetupSheetsRow_(add) {
  // ── setup()-managed sheets ──────────────────────────────────────────
  try {
    var ss = openSpreadsheet_();
    var expected = ['Access Control', 'Alert Config', 'Alert Log', 'Pipeline Health',
                    'Digest Config', 'Agent Alias Overrides', 'Orphan Fix Log',
                    'Dept Config', 'Report Usage',
                    'Queue Report Subscribers',    // O-5: the tenth setup() sheet (INV-12)
                    'Company Holidays',            // H1: the eleventh (the holiday source, Operator State #27)
                    'Dashboard Standards',         // H2: the twelfth (the published standards, Operator State #37)
                    // SIG-9 (cycle 262, scan F47): the last three were never added
                    // here. Callback Number Log matters most -- a number is
                    // revealed only after its row lands there (#95).
                    // system-health.test.js compares this list to setup()'s own.
                    'Exception Days', 'Partial Days', 'Callback Number Log'];
    var missing = expected.filter(function (n) { return !ss.getSheetByName(n); });
    add('sheets', 'setup-sheets', 'setup()-managed sheets',
      missing.length ? 'warn' : 'ok',
      missing.length ? ('missing: ' + missing.join(', ')) : (expected.length + ' present'),
      missing.length ? 'Re-run setup() from the editor as an admin (Operator State #6) — writers against missing sheets silently no-op.' : '');
  } catch (e) { add('sheets', 'setup-sheets', 'setup()-managed sheets', 'warn', 'probe failed', String(e && e.message || e)); }
}

/**
 * PURE (G5, cycle 261 E1). The raw queue names in the rows' per-queue split
 * (col AI / dqe_history.queue_split) that `mapped` (lowercased raw names ->
 * true) does not claim, with their rings, answers, days and agents -- busiest
 * first; queues with no ring are left out. Sentinel rows (INV-23) are skipped,
 * as the narrowing skips them. Returns { queues, splitRows }.
 */
function healthUnmappedSplitQueues_(rows, mapped) {
  var by = {}, splitRows = 0;
  (rows || []).forEach(function (row) {
    var agent = String((row && row.agent) || '').trim();
    if (!agent || /^A_Q_/.test(agent) || agent === 'Backup CSR') return;
    var raw = String(row.queueSplit == null ? '' : row.queueSplit).trim();
    if (!raw) return;
    var split;
    try { split = JSON.parse(raw); } catch (e) { return; }
    if (!split || typeof split !== 'object') return;
    splitRows++;
    Object.keys(split).forEach(function (q) {
      var k = String(q).trim().toLowerCase();
      if (!k || (mapped && mapped[k])) return;
      var e = split[q] || {};
      var b = by[q] = by[q] || { queue: q, rung: 0, answered: 0, days: {}, agents: {} };
      b.rung += Number(e.r) || 0;
      b.answered += Number(e.a) || 0;
      if (row.dateIso) b.days[row.dateIso] = true;
      b.agents[agent] = true;
    });
  });
  var queues = Object.keys(by).map(function (q) {
    var b = by[q];
    return { queue: q, rung: b.rung, answered: b.answered,
             days: Object.keys(b.days).length, agents: Object.keys(b.agents).length };
  }).filter(function (b) { return b.rung > 0; })
    .sort(function (a, b) { return b.rung - a.rung || (a.queue < b.queue ? -1 : 1); });
  return { queues: queues, splitRows: splitRows };
}

/**
 * G5 (cycle 261 E1): a raw queue name in the feed that NO department claims.
 * Under QUEUE_SPLIT_SCOPE=dept (production, #42) its calls leave every
 * department's per-agent figures, and its queue-only abandons reach no Missed
 * card -- with nothing on any page saying so (the chip that once did is
 * hidden; the audit, #41, is editor-run). Reads the DQE rows through the ACTIVE
 * source: the sheet in the fast half, Neon in the Neon half, so the fast half
 * never opens Neon (R21). A detector: it sees every day, exception days included.
 */
function healthUnmappedQueueRow_(add, ctx) {
  var label = 'Feed queues mapped to no department';
  var src = 'sheet';
  try { src = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet'; } catch (eS) { src = 'sheet'; }
  var useNeon = src === 'neon';
  if ((ctx.part === 'fast' && useNeon) || (ctx.part === 'neon' && !useNeon)) return;
  if (typeof getLatestDataDate !== 'function' || typeof sheetFetchDqeRows_ !== 'function'
      || typeof inboundQueuesForDept_ !== 'function') {
    add('config', 'queue-unmapped', label, 'muted', 'n/a (probe unavailable)');
    return;
  }
  try {
    var to = getLatestDataDate();
    if (!to) { add('config', 'queue-unmapped', label, 'muted', 'no DQE data'); return; }
    var from = healthIsoMinusDays_(to, HEALTH_QUEUE_UNMAPPED_DAYS_ - 1);
    var rows = null;
    if (useNeon && typeof neonFetchDqeRows_ === 'function') {
      rows = neonFetchDqeRows_(from, to);
      if (typeof neonDqeRowsUsable_ === 'function' && !neonDqeRowsUsable_(rows)) rows = null;
    }
    if (!rows) rows = sheetFetchDqeRows_(from, to);
    var mapped = {};
    getAllDepartments_().forEach(function (d) {
      var qs = [];
      try { qs = inboundQueuesForDept_(d, { includeChildren: false }) || []; } catch (eQ) { qs = []; }
      qs.forEach(function (q) { var k = String(q || '').trim().toLowerCase(); if (k) mapped[k] = true; });
    });
    var res = healthUnmappedSplitQueues_(rows, mapped);
    var scope = (typeof getQueueSplitScope_ === 'function') ? getQueueSplitScope_() : 'off';
    if (!res.splitRows) {
      add('config', 'queue-unmapped', label, 'muted',
        'no per-queue split in ' + from + ' to ' + to,
        'The split (col AI) is written by the daily build; a window with none is pre-Phase-1 data or a build '
        + 'that left it blank (Operator State #40).');
      return;
    }
    if (!res.queues.length) {
      add('config', 'queue-unmapped', label, 'ok',
        'every queue in the per-queue split ' + from + ' to ' + to + ' maps to a department');
      return;
    }
    add('config', 'queue-unmapped', label, 'warn',
      res.queues.length + ' queue(s) mapped to no department: '
        + res.queues.slice(0, 5).map(function (q) {
          return q.queue + ' (' + q.rung + ' rings over ' + q.days + ' day' + (q.days === 1 ? '' : 's') + ')';
        }).join('; ') + (res.queues.length > 5 ? ' …' : ''),
      (scope === 'dept'
        ? 'QUEUE_SPLIT_SCOPE=dept: these calls are left out of EVERY department\'s per-agent figures, and their '
          + 'queue-only abandons reach no Missed card. '
        : 'QUEUE_SPLIT_SCOPE is off, so per-agent figures still count them, but their queue-only abandons reach no '
          + 'Missed card, and they drop out the day the scope is set to dept (#42). ')
      + 'Add the RAW name to the owning department\'s "Inbound queue aliases" in Dept Config (Operator State '
      + '#14); auditQueueSplitAttribution() (#41) shows a date\'s full picture.');
  } catch (e) { add('config', 'queue-unmapped', label, 'warn', 'probe failed', String(e && e.message || e)); }
}

// ── CNH-2 (cycle 262 Batch 2, scan F3): caller numbers stored as dial-ins ────
// One grouped read over the two tables that store a "number dialed in". Only
// numbers with at most two distinct party hashes come back -- a caller's own
// number can pair with nothing else -- plus a count of extension-length values.
// The verdict is Util.gs::dialInVerdict_, the readers' own rule, so this row
// counts exactly the rows the reports are hiding.
var HEALTH_DIALIN_LABEL_ = 'Caller numbers stored as dial-ins';
var HEALTH_DIALIN_TARGETS_ = [
  { table: 'direct_calls', dial: "to_jsonb(t)->>'dial_in'", hash: 't.other_hash', scope: "t.direction = 'in' AND t.side = 'ext'" },
  { table: 'inbound_calls', dial: 't.dial_in_number', hash: 't.caller_hash', scope: 'TRUE' },
];

/** Rows { tb, n, h1, h2, c, first, last } and { tb, short } per table; a table that cannot be read is { tb, error }. */
function healthDialInPartyProbe_(conn) {
  var out = [];
  HEALTH_DIALIN_TARGETS_.forEach(function (tg) {
    try {
      var sql = "SELECT json_build_object('cand', (SELECT COALESCE(json_agg(x), '[]') FROM ("
        + 'SELECT ' + tg.dial + ' AS n, min(' + tg.hash + ') AS h1, max(' + tg.hash + ') AS h2, count(*) AS c, '
        + 'min(t.call_date)::text AS first, max(t.call_date)::text AS last '
        + 'FROM ' + tg.table + ' t WHERE ' + tg.scope + ' AND length(COALESCE(' + tg.dial + ", '')) >= 10 "
        + 'GROUP BY 1 HAVING count(DISTINCT ' + tg.hash + ') <= 2) x), '
        + "'short', (SELECT count(*) FROM " + tg.table + ' t WHERE length(COALESCE(' + tg.dial + ", '')) BETWEEN 1 AND 9))::text AS j";
      var st = conn.createStatement();
      try { st.setQueryTimeout(30); } catch (eT) { /* best-effort (NTQ-2: 30 s is the platform maximum) */ }
      var rs = st.executeQuery(sql);
      var j = rs.next() ? rs.getString('j') : null;
      rs.close(); st.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'coverage');
      var o = j ? JSON.parse(j) : {};
      (o.cand || []).forEach(function (r) { r.tb = tg.table; out.push(r); });
      out.push({ tb: tg.table, short: Number(o.short) || 0 });
    } catch (e) {
      var msg = String(e && e.message || e);
      // A table the capture has not created yet is not a fault (the ncMissingTableError_ rule).
      if (!(typeof ncMissingTableError_ === 'function' && ncMissingTableError_(msg))) out.push({ tb: tg.table, error: msg });
    }
  });
  return out;
}

/** The Health row { status, value, hint } for a probe's rows. No number ever reaches it. */
function healthDialInPartyVerdict_(rows) {
  var by = {};
  var slot = function (tb) { return by[tb] || (by[tb] = { party: 0, unknown: 0, short: 0, first: '', last: '', error: '' }); };
  (rows || []).forEach(function (r) {
    var b = slot(r.tb);
    if (r.error) { b.error = r.error; return; }
    if (r.short != null) { b.short += Number(r.short) || 0; return; }
    var v = dialInVerdict_(r.n, [r.h1, r.h2]);
    if (v !== 'party' && v !== 'unknown') return;
    b[v] += Number(r.c) || 0;
    if (v === 'party') {
      if (r.first && (!b.first || r.first < b.first)) b.first = r.first;
      if (r.last && r.last > b.last) b.last = r.last;
    }
  });
  var tables = Object.keys(by);
  var sum = function (k) { return tables.reduce(function (n, t) { return n + by[t][k]; }, 0); };
  var per = function (k) { return tables.filter(function (t) { return by[t][k]; }).map(function (t) { return t + ' ' + by[t][k]; }).join(', '); };
  var errors = tables.filter(function (t) { return by[t].error; }).map(function (t) { return t + ': ' + by[t].error; });
  var party = sum('party'), unknown = sum('unknown'), short = sum('short');
  var hidden = 'Reports already hide these (they show a stored dial-in only when it is proven not to be the caller\'s own number).';
  var extra = (unknown ? ' ' + unknown + ' more row(s) hold a dial-in nothing proves is a company line (no stored caller hash) -- '
      + 'hidden too; repairUnprovenDialIns() in cdr-import clears them (read #104 first: it also clears a real line only anonymous callers ever dialed).' : '')
    + (short ? ' ' + short + ' row(s) hold an extension-length value; the repair clears those.' : '')
    + (errors.length ? ' Could not check: ' + errors.join('; ') + '.' : '');
  var secretSet = !!dialInGuardState_().secret;
  if (!secretSet) {
    return { status: 'warn', value: 'HMAC_SECRET is not set in this project',
      hint: 'Without it no stored dial-in can be checked against its caller hash, so every report hides every dial-in '
        + 'number that is not a DIAL_IN_LABELS line. Set HMAC_SECRET to the value cdr-import uses (Operator State #17).' + extra };
  }
  if (party) {
    var first = tables.map(function (t) { return by[t].first; }).filter(Boolean).sort()[0] || '';
    var last = tables.map(function (t) { return by[t].last; }).filter(Boolean).sort().slice(-1)[0] || '';
    return { status: 'warn',
      value: party + ' row(s) still hold a caller\'s own number as the dial-in (' + per('party') + ')'
        + (first ? ', calls from ' + first + (last && last !== first ? ' to ' + last : '') : ''),
      hint: hidden + ' To remove them from storage: in cdr-import run previewDialInHandOvers(), take a Neon backup, then '
        + 'repairDialInHandOvers() (Operator State #104). Neon backups taken before the repair keep the old rows until they age out (#28).' + extra };
  }
  if (errors.length) return { status: 'warn', value: 'could not check ' + errors.length + ' table(s)', hint: errors.join('; ') + '.' };
  return { status: 'ok',
    value: 'none found' + (unknown ? ' · ' + unknown + ' row(s) with an unproven dial-in (hidden)' : '') + (short ? ' · ' + short + ' extension-length' : ''),
    hint: extra ? hidden + extra : '' };
}

/**
 * ST3 (broad-scan cycle 261, owner option B): the "rule changed -- dates still
 * on the old rule" register. cdr-import (and cdr-report's DQE safety net)
 * append a row to the `Build Ledger` tab each time they REBUILD a date's
 * output, stamped with BUILD_LEDGER_RULES_VERSION_ (buildDQEHistoricalData.js,
 * both INV-16 copies). This list names what each version changed.
 *
 * TO ADD A RULE that does not rewrite past dates: bump the version there and
 * add an entry here with that version, the outputs it changes (DQE / Direct /
 * Inbound / Outbound) and a sentence a manager-facing admin can act on.
 * tests/unit/build-ledger.test.js fails when the newest version here and the
 * build's disagree.
 * Version 1 is the ledger's start: every rule in force when it began.
 */
var IMPORT_RULE_CHANGES_ = [
  { version: 1, id: 'baseline', outputs: ['DQE', 'Direct', 'Inbound', 'Outbound', 'CDR', 'QCD', 'CSR', 'DirectCalls'],
    rule: 'the rules in force when the ledger began -- including this cycle\'s TT-1 (DQE talk on an '
      + 'agent\'s own outgoing answer leg) and VT-1 (CDR Historical rows for every roster name and '
      + 'extension), which no date built before the ledger carries' },
  { version: 2, id: 'CNH-3', outputs: ['Outbound', 'Direct', 'DirectCalls'],
    rule: 'a call an employee placed and then handed to a colleague is the placer\'s outbound call -- it used to be '
      + 'left out of Outbound and of the placer\'s Direct figures (cycle 262, scan F4). Such calls are few, so a date '
      + 'on the old rule is short by at most a handful of outbound calls' },
  { version: 3, id: 'CNH-7', outputs: ['Inbound'],
    rule: 'a call an employee placed and then handed to a colleague is kept in the inbound capture but marked '
      + '(internal, naming who placed it), so it is left out of every inbound figure -- it used to count as an '
      + 'answered inbound call no customer placed (owner ruling 2026-12-22). Such calls are few' },
  { version: 4, id: 'PNA-1', outputs: ['CSR', 'QCD'],
    rule: 'CSR Transfer and the CSR rows of the queue report match a person to the CSR team by their roster name, '
      + 'however 8x8 spelled it -- an agent whose feed name differs from the roster (a nickname left out or '
      + 'un-parenthesized) used to have no CSR Transfer row, and their calls fell on the wrong side of the '
      + 'CSR queue rows (cycle 262, scan F49). Only dates on which such an agent took calls differ' },
];
var HEALTH_BUILD_LEDGER_SHEET_ = 'Build Ledger';
var HEALTH_RULE_REGISTER_SHOW_ = 6;

/**
 * ST3 (pure): the latest version per (date, output) and, per rule after the
 * baseline, the recorded dates still below it (newest first). A date absent
 * from the ledger was built before it began and is reported as such, never
 * listed (that is all history at first).
 */
function healthRuleRegister_(ledgerRows, changes, dqeIsos) {
  var latest = {};
  var first = '', bad = 0, began = '';
  (ledgerRows || []).forEach(function (r) {
    var iso = String(r[0] || '').trim(), out = String(r[1] || '').trim();
    var at = String(r[2] || '').trim(), ver = Number(String(r[3] || '').trim());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !out || !(ver >= 1)) { if (iso || out) bad++; return; }
    var k = iso + '|' + out;
    if (!latest[k] || at > latest[k].at) latest[k] = { iso: iso, out: out, at: at, ver: ver };
    if (!first || iso < first) first = iso;
    // BRS-9: when the ledger BEGAN -- its earliest write, a moment, which is
    // not its earliest call date (an old date re-imported last week is recorded
    // too).
    if (/^\d{4}-\d{2}-\d{2}T/.test(at) && (!began || at < began)) began = at;
  });
  var keys = Object.keys(latest);
  var dates = {};
  keys.forEach(function (k) { dates[latest[k].iso] = true; });
  var current = 0;
  (changes || []).forEach(function (c) { if (c.version > current) current = c.version; });
  var behind = [];
  (changes || []).forEach(function (c) {
    if (!(c.version > 1)) return;
    var hit = {};
    keys.forEach(function (k) {
      var e = latest[k];
      if (c.outputs.indexOf(e.out) !== -1 && e.ver < c.version) (hit[e.iso] = hit[e.iso] || []).push(e.out);
    });
    var isos = Object.keys(hit).sort().reverse();
    if (isos.length) behind.push({ change: c, dates: isos.map(function (d) { return { iso: d, outputs: hit[d].sort() }; }) });
  });
  // BRS-9 (scan F34, FO-261-11): DQE dates with NO ledger row. A ledger write
  // is best-effort and a failure is logged only, so such a date used to read
  // exactly like history built before the ledger began. A call date AFTER the
  // day the ledger began cannot have been built before it, so any such date
  // the DQE sheet holds must have a DQE row here; one that does not is named.
  // (Strictly after: a same-day build could just precede the first write.)
  var beganIso = began ? began.slice(0, 10) : '';
  var unrecorded = [];
  if (beganIso && dqeIsos) {
    var seen = {};
    dqeIsos.forEach(function (d) {
      d = String(d || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d <= beganIso || seen[d] || latest[d + '|DQE']) return;
      seen[d] = true;
      unrecorded.push(d);
    });
    unrecorded.sort().reverse();
  }
  return { first: first, recordedDates: Object.keys(dates).length, current: current, behind: behind, unreadable: bad,
    began: beganIso, unrecorded: unrecorded, unrecordedChecked: !!(beganIso && dqeIsos) };
}

/**
 * BRS-9: the DQE sheet's date column as ISO strings (the shared per-execution
 * read, dqeDateColumnIso_), or null when it cannot be read here -- the rule
 * register then says nothing about unrecorded dates instead of "none".
 */
function healthDqeSheetIsos_(ss) {
  try {
    if (typeof dqeDateColumnIso_ !== 'function' || typeof SHEETS === 'undefined' || !ss) return null;
    var sh = ss.getSheetByName(SHEETS.HISTORICAL);
    if (!sh) return null;
    var last = sh.getLastRow();
    if (last < 2) return [];
    return dqeDateColumnIso_(sh, last, ss.getSpreadsheetTimeZone());
  } catch (e) { return null; }
}

/** ST3: Health row -- dates still built under an older import rule. */
function healthRuleRegisterRow_(add) {
  var label = 'Dates on an older import rule';
  try {
    var ss = openSpreadsheet_();
    var sh = ss ? ss.getSheetByName(HEALTH_BUILD_LEDGER_SHEET_) : null;
    if (!sh) {
      add('pipeline', 'rule-register', label, 'muted', 'build ledger not started',
        'cdr-import writes the `' + HEALTH_BUILD_LEDGER_SHEET_ + '` tab from its first import after the ST3 deploy '
        + '(Operator State #96). Until then nothing records which rules built a date.');
      return;
    }
    var last = sh.getLastRow();
    var rows = last > 1 ? sh.getRange(2, 1, last - 1, 6).getDisplayValues() : [];
    var res = healthRuleRegister_(rows, IMPORT_RULE_CHANGES_, healthDqeSheetIsos_(ss));
    var before = res.first
      ? 'Dates before ' + res.first + ' were built before the ledger began, so they predate every rule it lists'
      : '';
    var base = IMPORT_RULE_CHANGES_.filter(function (c) { return c.version === 1; })[0];
    if (!res.recordedDates) {
      add('pipeline', 'rule-register', label, 'muted', 'build ledger empty',
        'The tab exists but holds no readable row yet' + (res.unreadable ? ' (' + res.unreadable + ' unreadable)' : '')
        + '. It fills from the next import (#96).');
      return;
    }
    // BRS-9: DQE dates after the ledger began that it never recorded.
    var unrec = res.unrecorded || [];
    var unrecValue = unrec.length
      ? unrec.length + ' DQE date(s) with no ledger row -- ' + unrec.slice(0, HEALTH_RULE_REGISTER_SHOW_).join(', ')
        + (unrec.length > HEALTH_RULE_REGISTER_SHOW_ ? ' …' : '')
      : '';
    var unrecHint = unrec.length
      ? ' The dates with no ledger row are in DQE Historical Data and fall after the ledger began (' + res.began
        + '), so they were built since -- but their ledger write did not land (it is best-effort and logged only), '
        + 'or the project that built them was not yet on the ledger code. Which rules built them is unknown; '
        + 're-import each to record it (#56).'
      : '';
    if (!res.behind.length) {
      add('pipeline', 'rule-register', label, (res.unreadable || unrec.length) ? 'warn' : 'ok',
        res.recordedDates + ' date(s) recorded since ' + res.first + ', all on the current rules (v' + res.current + ')'
          + (res.unreadable ? '; ' + res.unreadable + ' unreadable ledger row(s)' : '')
          + (unrecValue ? '; ' + unrecValue : ''),
        before + (base ? ': ' + base.rule : '') + '. Re-import such a date to bring it onto them (#56).' + unrecHint);
      return;
    }
    var parts = res.behind.map(function (b) {
      var shown = b.dates.slice(0, HEALTH_RULE_REGISTER_SHOW_).map(function (d) {
        return d.iso + ' (' + d.outputs.join(', ') + ')';
      });
      return b.change.id + ': ' + b.dates.length + ' date(s) -- ' + shown.join(', ')
        + (b.dates.length > HEALTH_RULE_REGISTER_SHOW_ ? ' …' : '');
    });
    add('pipeline', 'rule-register', label, 'warn', parts.join('; ') + (unrecValue ? '; ' + unrecValue : ''),
      res.behind.map(function (b) { return b.change.id + ' (v' + b.change.version + '): ' + b.change.rule; }).join(' ')
      + ' Re-import each listed date (CDR Tools -> Make a date whole, or Manual Export; Operator State #56): inside '
      + 'the ~14-day Call_Legs window it is a plain re-import, an older date needs its source re-imported first. '
      + before + '.' + unrecHint);
  } catch (e) { add('pipeline', 'rule-register', label, 'warn', 'probe failed', String(e && e.message || e)); }
}

// HST-1 (broad-scan cycle 262, Expansion H1 / G2): what history is still OWED.
// cdr-import publishes the `History Status` tab -- a row per recent date (and
// every date on a pending list) with what it holds, what it is owed, who has
// to act and the next action. Its lists live in cdr-import's Script Properties
// and workbook, which this project cannot read, so the tab is the only place
// the dashboard can see a bulk Neon copy HELD for a person, a bulk date that
// failed, or a parked import. This row reads the tab; it computes nothing.
// The sheet name, the format number and the column NAMES are pinned against
// cdr-import's by history-status.test.js. Operator State #105.
var HEALTH_HISTORY_STATUS_SHEET_ = 'History Status';
var HEALTH_HISTORY_STATUS_FORMAT_ = 1;
var HEALTH_HISTORY_STATUS_STALE_DAYS_ = 3;   // the nightly prune publishes daily; past this nothing is publishing
var HEALTH_HISTORY_STATUS_SHOW_ = 4;

/**
 * HST-1 (PURE): the row's verdict from the tab's display grid.
 * grid[0] = meta key/value pairs, grid[1] = headers, grid[2..] = one date each.
 * Returns { status, value, hint }.
 */
function healthHistoryOwedVerdict_(grid, todayIso) {
  var where = 'the "' + HEALTH_HISTORY_STATUS_SHEET_ + '" tab in the CDR Report workbook (Operator State #105)';
  var refresh = 'CDR Import → CDR Tools → Refresh History Status republishes it now.';
  if (!grid || grid.length < 2) {
    return { status: 'warn', value: 'tab is empty', hint: 'Nothing has been published into ' + where + '. ' + refresh };
  }
  var meta = {};
  for (var i = 0; i + 1 < grid[0].length; i += 2) {
    var k = String(grid[0][i] || '').trim();
    if (k) meta[k] = String(grid[0][i + 1] || '').trim();
  }
  if (String(meta.Format || '') !== String(HEALTH_HISTORY_STATUS_FORMAT_)) {
    return { status: 'warn', value: 'layout not recognised (format ' + (meta.Format || 'missing') + ')',
      hint: 'The tab was written by a different version of cdr-import than this dashboard reads. Push cdr-import and '
        + 'deploy the dashboard from the same commit, then ' + refresh };
  }
  var head = grid[1].map(function (h) { return String(h || '').trim(); });
  var col = function (name) { return head.indexOf(name); };
  var cDate = col('Date'), cOwed = col('Owed'), cNeeds = col('Needs'), cNext = col('Next action');
  if (cDate < 0 || cOwed < 0 || cNeeds < 0 || cNext < 0) {
    return { status: 'warn', value: 'layout not recognised (a column is missing)',
      hint: 'Expected Date / Owed / Needs / Next action in row 2 of ' + where + '. ' + refresh };
  }
  var you = [], auto = 0, dates = 0;
  for (var r = 2; r < grid.length; r++) {
    var iso = String(grid[r][cDate] || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) continue;
    dates++;
    var needs = String(grid[r][cNeeds] || '').trim();
    if (needs === 'you') you.push({ iso: iso, owed: String(grid[r][cOwed] || ''), next: String(grid[r][cNext] || '') });
    else if (needs === 'auto') auto++;
  }
  var published = String(meta.Published || '');
  var pubIso = published.slice(0, 10);
  var age = -1;
  if (/^\d{4}-\d{2}-\d{2}$/.test(pubIso) && /^\d{4}-\d{2}-\d{2}$/.test(String(todayIso || ''))) {
    var a = pubIso.split('-').map(Number), b = String(todayIso).split('-').map(Number);
    age = Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
  }
  var stale = age < 0 || age > HEALTH_HISTORY_STATUS_STALE_DAYS_;
  var neonUnchecked = String(meta.Neon || '').indexOf('checked') !== 0;
  var notRead = String(meta['Not read'] || '');
  var notShown = Number(meta['Dates not shown']) || 0;
  var tail = ' Published ' + (published || 'at an unknown time') + (meta.By ? ' (' + meta.By + ')' : '') + '.'
    + (neonUnchecked ? ' Neon was ' + meta.Neon + ' at that publish, so its seven columns read "?" and no Neon gap is judged.' : '')
    + (notShown ? ' ' + notShown + ' older date(s) that owe nothing are not shown.' : '');
  if (stale) {
    return { status: 'warn',
      value: (age < 0 ? 'publish time unreadable' : 'last published ' + age + ' days ago (' + pubIso + ')')
        + (you.length ? ' · ' + you.length + ' date(s) needed action then' : ''),
      hint: 'The tab is refreshed by cdr-import\'s nightly retention prune, after each daily import and at the end of a '
        + 'bulk run, so a tab this old means none of those is running (is the prune trigger installed? Operator State #43). '
        + refresh };
  }
  if (you.length) {
    var shown = you.slice(0, HEALTH_HISTORY_STATUS_SHOW_);
    return { status: 'warn',
      value: you.length + ' date(s) need action — ' + shown.map(function (y) { return y.iso + ' (' + y.owed + ')'; }).join(', ')
        + (you.length > shown.length ? ' …' : '') + (auto ? ' · ' + auto + ' more clearing on their own' : ''),
      hint: shown.map(function (y) { return y.iso + ': ' + y.next; }).join(' ')
        + ' Every date and its next action is in ' + where + '. CDR Import → CDR Tools → "Finish what is owed…" '
        + 'does by itself what it can of these and emails the rest (Operator State #106).' + tail
        + (notRead ? ' NOT READ at that publish: ' + notRead + '.' : '') };
  }
  if (notRead) {
    return { status: 'warn', value: 'a pending list could not be read',
      hint: notRead + '. Dates on that list are not shown as owed until it reads again; see ' + where + '.' + tail };
  }
  return { status: 'ok',
    value: 'nothing waiting on a person across ' + dates + ' date(s)' + (auto ? ' · ' + auto + ' clearing on their own' : '')
      + (neonUnchecked ? ' · Neon not checked' : ''),
    hint: 'Per date: the Call_Legs tab, the six history sheets, the seven Neon tables, the import rules version and '
      + 'every pending list (bulk queue, Pending Archive, the bulk run\'s Neon copy, the mirror queue, failed imports, '
      + 'failed bulk dates, the export tabs) — ' + where + '.' + tail };
}

/** HST-1: Health row -- dates history still owes something (reads the tab cdr-import publishes). */
function healthHistoryOwedRow_(add) {
  var label = 'History: dates owed something';
  try {
    var ss = openSpreadsheet_();
    var sh = ss ? ss.getSheetByName(HEALTH_HISTORY_STATUS_SHEET_) : null;
    if (!sh) {
      add('pipeline', 'history-owed', label, 'muted', 'not published yet',
        'cdr-import writes the `' + HEALTH_HISTORY_STATUS_SHEET_ + '` tab from its first nightly prune or daily import '
        + 'after the HST-1 push (or CDR Import → CDR Tools → Refresh History Status). Until then nothing lists, in one '
        + 'place, what each date holds and is still owed (Operator State #105).');
      return;
    }
    var v = healthHistoryOwedVerdict_(sh.getDataRange().getDisplayValues(), Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'));
    add('pipeline', 'history-owed', label, v.status, v.value, v.hint);
  } catch (e) { add('pipeline', 'history-owed', label, 'warn', 'probe failed', String(e && e.message || e)); }
}

// ── RLG-1 / RLG-2 (broad-scan cycle 262, Expansion H3 / G3): the Run Ledger ──
// cdr-import and cdr-report append one row per APPLY run of a one-time repair
// to the `Run Ledger` tab of this workbook (runLedger.js in each project --
// Ran At | Project | Tool | Outcome | Rows | Notes | Build Stamp). Their own
// Script Properties are out of this project's reach, so until this tab the
// Health page could not say whether #104, #72, #73 or #90 had been run at all.
// Two rows read it: `run-ledger` (the last run of each repair it watches) and
// `finish-owed` (a "Finish what is owed" session in flight, done or stalled,
// FO-262-23). The dashboard never writes the tab (INV-01). Operator State #107.
var HEALTH_RUN_LEDGER_SHEET_ = 'Run Ledger';
var HEALTH_RUN_LEDGER_SCAN_ROWS_ = 600;
var HEALTH_RUN_LEDGER_BAD_ = ['FAILED', 'partial', 'STOPPED'];
var HEALTH_RUN_LEDGER_ALSO_MAX_ = 6;
var HEALTH_FINISH_OWED_TOOL_ = 'finishWhatIsOwed';
var HEALTH_FINISH_OWED_STALL_HOURS_ = 26;   // a session ends itself at 24 h and records its end
// The one-time repairs the row watches: the tool's function name, its Operator State item, what it repairs.
var HEALTH_RUN_LEDGER_REPAIRS_ = [
  { tool: 'repairDialInHandOvers', item: 104, what: 'a caller\'s number stored as the dial-in' },
  { tool: 'rewritePerCallAgentNames', item: 72, what: 'stored per-call agent names' },
  { tool: 'repairQcdViolationFlags', item: 73, what: 'QCD violation flags' },
  { tool: 'rebuildDirectCallHeldDates', item: 90, what: 'the per-call direct list for the held dates' },
];

/**
 * PURE. The newest row per tool from a Run Ledger grid (row 0 = headers;
 * display values). Returns { byTool: { tool: {at, atMs, project, outcome,
 * rows, notes} }, firstAt, count } or null when the layout is not recognised.
 */
function healthRunLedgerParse_(grid) {
  if (!grid || !grid.length) return { byTool: {}, firstAt: '', count: 0 };
  var head = grid[0].map(function (h) { return String(h || '').trim(); });
  var c = { at: head.indexOf('Ran At'), project: head.indexOf('Project'), tool: head.indexOf('Tool'),
            outcome: head.indexOf('Outcome'), rows: head.indexOf('Rows'), notes: head.indexOf('Notes') };
  if (c.at < 0 || c.tool < 0 || c.outcome < 0) return null;
  var byTool = {}, firstAt = '', count = 0;
  for (var i = 1; i < grid.length; i++) {
    var tool = String(grid[i][c.tool] || '').trim();
    var at = String(grid[i][c.at] || '').trim();
    var ms = Date.parse(at);
    if (!tool || isNaN(ms)) continue;
    count++;
    if (!firstAt || at < firstAt) firstAt = at;
    if (byTool[tool] && byTool[tool].atMs > ms) continue;
    byTool[tool] = { at: at, atMs: ms, project: c.project < 0 ? '' : String(grid[i][c.project] || ''),
                     outcome: String(grid[i][c.outcome] || '').trim(),
                     rows: c.rows < 0 ? '' : String(grid[i][c.rows] || ''),
                     notes: c.notes < 0 ? '' : String(grid[i][c.notes] || '') };
  }
  return { byTool: byTool, firstAt: firstAt, count: count };
}

/** PURE. 'YYYY-MM-DD HH:MM UTC' from the ledger's ISO stamp. */
function healthRunLedgerWhen_(at) {
  return String(at || '').slice(0, 16).replace('T', ' ') + ' UTC';
}

/** PURE. RLG-1: the `run-ledger` row for a parsed ledger. */
function healthRunLedgerVerdict_(parsed) {
  var where = 'the "' + HEALTH_RUN_LEDGER_SHEET_ + '" tab in the CDR Report workbook (Operator State #107)';
  var watched = HEALTH_RUN_LEDGER_REPAIRS_.map(function (r) { return '#' + r.item + ' ' + r.tool; }).join(', ');
  if (!parsed) {
    return { status: 'warn', value: 'layout not recognised',
      hint: 'Expected Ran At / Tool / Outcome in row 1 of ' + where + '. Push cdr-import and cdr-report and deploy the dashboard from the same commit.' };
  }
  if (!parsed.count) {
    return { status: 'muted', value: 'no run on record yet',
      hint: 'cdr-import and cdr-report record each one-time repair\'s APPLY run in ' + where + ' from their next push. '
        + 'A repair run before that push is not on record, so this row cannot say whether it was done. Watched: ' + watched + '.' };
  }
  var since = healthRunLedgerWhen_(parsed.firstAt);
  var recorded = 0, bad = [], lines = [];
  HEALTH_RUN_LEDGER_REPAIRS_.forEach(function (r) {
    var row = parsed.byTool[r.tool];
    if (!row) {
      lines.push('#' + r.item + ' ' + r.tool + ' (' + r.what + '): no run on record since the ledger began ' + since + '.');
      return;
    }
    recorded++;
    var isBad = HEALTH_RUN_LEDGER_BAD_.indexOf(row.outcome) !== -1;
    if (isBad) bad.push('#' + r.item);
    lines.push('#' + r.item + ' ' + r.tool + ': ' + row.outcome + ' ' + healthRunLedgerWhen_(row.at)
      + (row.notes ? ' — ' + row.notes : '') + (isBad ? ' RUN IT AGAIN (its item says how).' : ''));
  });
  var watchedNames = {};
  HEALTH_RUN_LEDGER_REPAIRS_.forEach(function (r) { watchedNames[r.tool] = true; });
  var also = Object.keys(parsed.byTool).filter(function (t) { return !watchedNames[t] && t !== HEALTH_FINISH_OWED_TOOL_; })
    .sort(function (a, b) { return parsed.byTool[b].atMs - parsed.byTool[a].atMs; });
  var alsoBad = also.filter(function (t) { return HEALTH_RUN_LEDGER_BAD_.indexOf(parsed.byTool[t].outcome) !== -1; });
  var total = HEALTH_RUN_LEDGER_REPAIRS_.length;
  var hint = lines.join(' ')
    + (also.length ? ' Also on record: ' + also.slice(0, HEALTH_RUN_LEDGER_ALSO_MAX_).map(function (t) {
        return t + ' ' + parsed.byTool[t].outcome + ' ' + healthRunLedgerWhen_(parsed.byTool[t].at);
      }).join('; ') + (also.length > HEALTH_RUN_LEDGER_ALSO_MAX_ ? ' …' : '') + '.' : '')
    + ' This row shows each repair\'s LAST apply run; whether it must be run again after a later push is in its item. '
    + 'Every run is in ' + where + '.';
  if (bad.length || alsoBad.length) {
    return { status: 'warn',
      value: (bad.length ? bad.join(', ') + ' did not finish' : alsoBad.join(', ') + ' did not finish')
        + ' · ' + recorded + ' of ' + total + ' watched repairs on record',
      hint: hint };
  }
  return { status: recorded === total ? 'ok' : 'muted',
    value: recorded + ' of ' + total + ' watched repairs on record' + (also.length ? ' · ' + also.length + ' other tool(s)' : ''),
    hint: hint };
}

/** PURE. RLG-2 (FO-262-23): the `finish-owed` row -- a "Finish what is owed" session in flight, done or stalled. */
function healthFinishOwedVerdict_(parsed, nowMs) {
  var how = 'CDR Import → CDR Tools → Finish what is owed… (Operator State #106)';
  var row = parsed && parsed.byTool ? parsed.byTool[HEALTH_FINISH_OWED_TOOL_] : null;
  if (!row) {
    return { status: 'muted', value: 'no run on record',
      hint: 'A run records its start and its end in the "' + HEALTH_RUN_LEDGER_SHEET_ + '" tab from the next cdr-import push. ' + how + '.' };
  }
  var when = healthRunLedgerWhen_(row.at);
  var hours = Math.max(0, Math.round((nowMs - row.atMs) / 3600000));
  if (row.outcome === 'started') {
    if (hours > HEALTH_FINISH_OWED_STALL_HOURS_) {
      return { status: 'warn', value: 'started ' + when + ' and no end on record (' + hours + ' h) — stalled',
        hint: 'A run ends itself within 24 hours and records its end, so a start this old with none after it means its closing '
          + 'run never happened: its trigger was removed, or the ledger could not be written. In the CDR Import workbook: '
          + 'CDR Tools → Bulk Export → Stop finishing what is owed, then start it again. The History Status tab '
          + '(#105) shows what is still owed either way.' };
    }
    return { status: 'ok', value: 'running — started ' + when + ' (' + hours + ' h ago)',
      hint: 'It works through what History Status lists and emails when it ends. To end it now: CDR Tools → Bulk Export → '
        + 'Stop finishing what is owed. ' + (row.notes ? row.notes + '.' : '') };
  }
  if (row.outcome === 'STOPPED') {
    return { status: 'warn', value: 'stopped ' + when + ' and needs you',
      hint: (row.notes || 'Its email has the reason') + '. Fix the cause, then ' + how + ' continues from where it stopped.' };
  }
  return { status: 'ok',
    value: (row.outcome === 'stopped' ? 'stopped by request ' : 'last run finished ') + when,
    hint: (row.notes ? row.notes + '. ' : '') + (row.rows ? row.rows + ' run(s). ' : '') + how + '.' };
}

/** RLG-1 / RLG-2: Health rows read from the Run Ledger tab (one bounded tail read for both). */
function healthRunLedgerRows_(add) {
  var repairs = 'One-time repairs: last runs';
  var finish = 'Finish what is owed: last run';
  try {
    var ss = openSpreadsheet_();
    var sh = ss ? ss.getSheetByName(HEALTH_RUN_LEDGER_SHEET_) : null;
    var parsed = { byTool: {}, firstAt: '', count: 0 };
    if (sh && sh.getLastRow() >= 2) {
      var last = sh.getLastRow();
      var width = Math.min(7, sh.getMaxColumns());
      var start = Math.max(2, last - HEALTH_RUN_LEDGER_SCAN_ROWS_ + 1);
      var grid = sh.getRange(1, 1, 1, width).getDisplayValues()
        .concat(sh.getRange(start, 1, last - start + 1, width).getDisplayValues());
      parsed = healthRunLedgerParse_(grid);
    }
    var v = healthRunLedgerVerdict_(parsed);
    add('pipeline', 'run-ledger', repairs, v.status, v.value, v.hint);
    var f = healthFinishOwedVerdict_(parsed, Date.now());
    add('pipeline', 'finish-owed', finish, f.status, f.value, f.hint);
  } catch (e) {
    add('pipeline', 'run-ledger', repairs, 'warn', 'probe failed', String(e && e.message || e));
  }
}

/**
 * ST4 (broad-scan cycle 261, E4): RELEASE READINESS -- the four manager
 * surfaces that are built and held back, and which of each one's
 * preconditions hold today. One row per surface, read from state the code
 * already keeps (Script Properties, the trigger map, the gate constant, the
 * two tools' recorded verdicts), so the page never runs a probe itself:
 *   ok    -- released and every precondition holds, OR held and ready to release
 *   muted -- held, and the hint names the next step (not a fault)
 *   warn  -- a release switch is ON while a precondition fails
 * The release itself stays the documented step in each item (#63 / #77 /
 * #48 / #95); this only says whether it is safe to take.
 */
var RELEASE_VETTING_MAX_AGE_DAYS_ = 30;
var RELEASE_PROBE_MAX_AGE_DAYS_ = 30;

/** PURE: the rows for a state snapshot `s` (see healthReleaseRows_). */
function releaseReadinessRows_(s) {
  var rows = [];
  var ageDays = function (iso) {
    var t = Date.parse(String(iso || ''));
    return isNaN(t) ? null : Math.floor((s.nowMs - t) / 86400000);
  };
  var day = function (iso) { return String(iso || '').slice(0, 10); };
  var row = function (key, label, released, unmet, readyText, doneText, item, always) {
    var hint = (unmet.length ? 'Still needed: ' + unmet.join('; ') + '. ' : '') + (always ? always + ' ' : '')
      + 'Operator State ' + item + '.';
    if (released) {
      rows.push({ key: key, label: label, status: unmet.length ? 'warn' : 'ok',
        value: unmet.length ? 'switched on, but: ' + unmet[0] : doneText, hint: hint });
    } else {
      rows.push({ key: key, label: label, status: unmet.length ? 'muted' : 'ok',
        value: unmet.length ? 'held -- next: ' + unmet[0] : readyText, hint: hint });
    }
  };

  // 1. The outbound views (6c, #63).
  var ob = [];
  if (!s.neonConfigured) ob.push('Neon is not configured on this project (#18)');
  var vAge = ageDays(s.vettingLast);
  // Vetting is a PRE-release check: once released, only the live wiring counts.
  if (s.obGated === false) { /* released: the vetting record no longer gates anything */ }
  else if (!s.vettingLast) ob.push('run runOutboundVettingCheck (#63 step 2) -- no run recorded');
  else if (!/^ok parity/.test(String(s.vettingResult || ''))) {
    ob.push('the last vetting run (' + day(s.vettingLast) + ') read "' + String(s.vettingResult || '').slice(0, 80)
      + '" -- release only on ok parity');
  } else if (vAge != null && vAge > RELEASE_VETTING_MAX_AGE_DAYS_) {
    ob.push('the last clean vetting run is ' + vAge + ' days old -- re-run it');
  }
  if (s.obGated == null) {
    rows.push({ key: 'rel-outbound', label: 'Outbound views for managers (6c)', status: 'muted', value: 'n/a (probe unavailable)', hint: 'Operator State #63.' });
  } else {
    row('rel-outbound', 'Outbound views for managers (6c)', !s.obGated, ob,
      'ready to release: vetting read ok parity on ' + day(s.vettingLast),
      'released to managers', '#63',
      s.obGated ? 'Release is the one-commit flip in #63 step 4.' : '');
  }

  // 1b. The Direct Calls data (DRL-1, #98): the same shape as the outbound
  // views -- a code switch, released on a recent clean vetting run.
  var dc = [];
  if (!s.neonConfigured) dc.push('Neon is not configured on this project (#18)');
  var dAge = ageDays(s.dcVettingLast);
  if (s.dcGated === false) { /* released: the vetting record no longer gates anything */ }
  else if (!s.dcVettingLast) dc.push('run runDirectVettingCheck (#98) -- no run recorded');
  else if (!/^ok parity/.test(String(s.dcVettingResult || ''))) {
    dc.push('the last vetting run (' + day(s.dcVettingLast) + ') read "' + String(s.dcVettingResult || '').slice(0, 80)
      + '" -- release only on ok parity');
  } else if (dAge != null && dAge > RELEASE_VETTING_MAX_AGE_DAYS_) {
    dc.push('the last clean vetting run is ' + dAge + ' days old -- re-run it');
  }
  if (s.dcGated == null) {
    rows.push({ key: 'rel-direct', label: 'Direct Calls data for managers', status: 'muted', value: 'n/a (probe unavailable)', hint: 'Operator State #98.' });
  } else {
    row('rel-direct', 'Direct Calls data for managers', !s.dcGated, dc,
      'ready to release: vetting read ok parity on ' + day(s.dcVettingLast),
      'released to managers', '#98',
      s.dcGated ? 'Release is the one-commit flip in #98.' : '');
  }

  // 2. The alert + coaching manager layer (Steps 5a/5b, #77).
  var nt = [];
  if (!s.alertsTriggerInstalled) nt.push('the daily alerts trigger is not installed (#8) -- the layer only changes a running alert');
  row('rel-notify', 'Manager alert layer (NOTIFY_MANAGER_EDIT)', s.notifyOn, nt,
    'ready to switch on', 'on -- managers can make their alerts stricter', '#77',
    s.notifyOn ? '' : 'Walk S63 first; switch it on from Admin > Alerts > Manager layer.');

  // 3. Coaching for managers (#48) -- released by a code change, so it is
  // always "held" here; ready means the engine has been running cleanly.
  var co = [];
  if (!s.coachingOn) co.push('arm the weekly engine (Admin > Coaching > Install weekly trigger)');
  else if (!s.coachingTriggerInstalled) co.push('COACHING_DELIVERY_ENABLED is on but no weekly trigger is installed');
  if (s.coachingOn && !s.coachingLast) co.push('no armed run recorded yet -- "Run now" or wait for Monday');
  else if (s.coachingOn && !/^ok/.test(String(s.coachingResult || ''))) {
    co.push('the last run (' + day(s.coachingLast) + ') read "' + String(s.coachingResult || '').slice(0, 80) + '"');
  }
  row('rel-coaching', 'Coaching for managers', false, co,
    'ready: the engine ran cleanly on ' + day(s.coachingLast), '', '#48',
    'Release is the gate swap in #48 (worklist gates, the menu item, the held manager email).');

  // 4. Callback numbers for managers (P11, #95).
  var cb = [];
  if (s.obGated !== false) cb.push('release the outbound views first (#63) -- until then a manager reaches no callback surface');
  if (!s.cdrImportIdSet) cb.push('set CDR_IMPORT_SS_ID');
  if (!s.hmacSet) cb.push('set HMAC_SECRET (#17)');
  if (!s.callbackLogSheet) cb.push('run setup() -- the Callback Number Log sheet is missing');
  var pAge = ageDays(s.probeLast);
  if (!s.probeLast) cb.push('run probeCallbackNumberLookup -- no run recorded');
  else if (String(s.probeResult || '') !== 'GOOD') cb.push('the last lookup check (' + day(s.probeLast) + ') read ' + (s.probeResult || '?') + ' -- it must read GOOD');
  else if (!s.callbackOn && pAge != null && pAge > RELEASE_PROBE_MAX_AGE_DAYS_) cb.push('the last GOOD lookup check is ' + pAge + ' days old -- re-run it');
  row('rel-callback', 'Callback numbers for managers (CALLBACK_NUMBERS_MANAGERS)', s.callbackOn, cb,
    'ready to switch on (add the manager menu item in the #63 release commit)', 'on -- managers can reveal their own departments\' numbers', '#95',
    s.callbackOn ? '' : 'Switch it on with the worklist page\'s "Allow managers" button.');
  return rows;
}

/** ST4: Health section -- the gated manager surfaces (fast half; no probe runs). */
function healthReleaseRows_(add, ctx) {
  var label = 'Release readiness';
  try {
    var props = ctx.props || PropertiesService.getScriptProperties();
    var installed = ctx.installed || {};
    var logSheet = false;
    try {
      var ss = openSpreadsheet_();
      logSheet = !!(ss && ss.getSheetByName((typeof SHEETS !== 'undefined' && SHEETS.CALLBACK_NUMBER_LOG) || 'Callback Number Log'));
    } catch (eS) { logSheet = false; }
    var s = {
      nowMs: Date.now(),
      neonConfigured: !!ctx.neonConfigured,
      obGated: (typeof OUTBOUND_VETTING_GATE_ === 'undefined') ? null : !!OUTBOUND_VETTING_GATE_,
      vettingLast: props.getProperty('OUTBOUND_VETTING_LAST'),
      vettingResult: props.getProperty('OUTBOUND_VETTING_LAST_RESULT'),
      dcGated: (typeof directVettingGated_ === 'function') ? directVettingGated_() : null,
      dcVettingLast: props.getProperty('DIRECT_VETTING_LAST'),
      dcVettingResult: props.getProperty('DIRECT_VETTING_LAST_RESULT'),
      notifyOn: String(props.getProperty('NOTIFY_MANAGER_EDIT') || '') === 'true',
      alertsTriggerInstalled: !!installed.runDailyAlerts_,
      coachingOn: String(props.getProperty('COACHING_DELIVERY_ENABLED') || '') === 'true',
      coachingTriggerInstalled: !!installed.runCoachingDelivery_,
      coachingLast: props.getProperty('COACHING_DELIVERY_LAST'),
      coachingResult: props.getProperty('COACHING_DELIVERY_LAST_RESULT'),
      callbackOn: String(props.getProperty('CALLBACK_NUMBERS_MANAGERS') || '') === 'true',
      cdrImportIdSet: !!props.getProperty('CDR_IMPORT_SS_ID'),
      hmacSet: !!props.getProperty('HMAC_SECRET'),
      callbackLogSheet: logSheet,
      probeLast: props.getProperty('CALLBACK_PROBE_LAST'),
      probeResult: props.getProperty('CALLBACK_PROBE_LAST_RESULT'),
    };
    releaseReadinessRows_(s).forEach(function (r) { add('release', r.key, r.label, r.status, r.value, r.hint); });
  } catch (e) { add('release', 'rel-error', label, 'warn', 'probe failed', String(e && e.message || e)); }
}

/** CH-4: Health section -- the workbook 10M-cell cap (R47). */
function healthWorkbookCellsRow_(add) {
  // R47: the workbook's 10M-CELL CAP. Google counts the ALLOCATED grid
  // (maxRows x maxColumns per tab), not the cells holding data, so an
  // oversized empty grid costs exactly as much as a full one. Nothing here
  // measured it until the workbook reached 9,983,599 of 10,000,000 and the
  // daily import's Direct write failed outright -- an outage with no prior
  // signal, where 36.7% of the cap was one tab's empty grid. Sheet-only
  // (metadata, no cell reads, no Neon), so it renders mid-outage in the fast
  // half. The trim itself lives in cdr-report (sheetSpace.js, Operator State
  // #62) because that project owns this workbook's maintenance.
  try {
    var wbSs = openSpreadsheet_();
    var wbTotal = 0, wbWorst = null, dqeAlloc = null;
    wbSs.getSheets().forEach(function (sh) {
      var alloc = sh.getMaxRows() * sh.getMaxColumns();
      if (sh.getName() === SHEETS.HISTORICAL) dqeAlloc = alloc;   // F30
      var waste = alloc - (Math.max(0, sh.getLastRow()) * Math.max(0, sh.getLastColumn()));
      wbTotal += alloc;
      if (!wbWorst || waste > wbWorst.waste) wbWorst = { name: sh.getName(), waste: waste };
    });
    var wbPct = Math.round((wbTotal / WORKBOOK_CELL_CAP_) * 100);
    var wbVal = wbTotal + ' of ' + WORKBOOK_CELL_CAP_ + ' cells (' + wbPct + '%)';
    if (wbWorst && wbWorst.waste > 0) {
      wbVal += ' · most reclaimable: ' + wbWorst.name + ' ' + wbWorst.waste;
    }
    add('sheets', 'workbook-cells', 'Workbook cell usage (10M cap)',
      wbPct >= WORKBOOK_CELL_WARN_PCT_ ? 'warn' : 'ok', wbVal,
      (wbPct >= WORKBOOK_CELL_WARN_PCT_
        ? 'Near the cap: at 100% every WRITE to this workbook fails, including the '
          + 'daily import\'s sheet writes, and the error names the workbook rather than '
          + 'the step. '
        : '')
      + 'Counts the ALLOCATED grid, not cells with data — an empty 12,000-row tab costs '
      + 'as much as a full one, so the lever is usually trimming grids, not deleting rows. '
      + 'CDR Report → CDR Tools → Workbook Cell Space → Audit, then Preview trim '
      + '(Operator State #62).');
    // F30: the repair-backup workbook (cdr-report, Operator State #59). The
    // dashboard cannot open it (its id is a cdr-report property), but every
    // snapshot is a copy of a grid it CAN measure: a full set of DQE
    // snapshots is KEEP x DQE's allocated grid. Past the cap the KEEPth copy
    // fails and every bulk repair apply refuses -- safe, but unforecast.
    if (dqeAlloc != null) {
      var hrSet = dqeAlloc * HEALTH_HR_BACKUP_KEEP_;
      var hrPct = Math.round((hrSet / WORKBOOK_CELL_CAP_) * 100);
      add('sheets', 'repair-backup-cells', 'Repair-backup workbook (forecast)',
        hrPct >= WORKBOOK_CELL_WARN_PCT_ ? 'warn' : 'ok',
        HEALTH_HR_BACKUP_KEEP_ + ' DQE snapshots = ' + hrSet + ' cells (' + hrPct + '% of its 10M cap)',
        (hrPct >= 100
          ? 'Over the cap: the next bulk repair that needs a DQE snapshot will fail to copy and refuse to apply. '
          : (hrPct >= WORKBOOK_CELL_WARN_PCT_ ? 'Near the cap: a full set of DQE snapshots will not fit soon. ' : ''))
        + 'Every bulk repair* apply copies the sheet into cdr-report\'s backup workbook first and keeps the newest '
        + HEALTH_HR_BACKUP_KEEP_ + ' per sheet (whole-grid copies). Levers: trim DQE\'s empty grid (Operator State #62), '
        + 'or start a fresh backup workbook by clearing HR_BACKUP_SS_ID in cdr-report (it self-creates; Operator State #59). '
        + 'A forecast from DQE\'s grid -- the backup workbook itself is not read.');
    }
  } catch (e) { add('sheets', 'workbook-cells', 'Workbook cell usage (10M cap)', 'warn', 'probe failed', String(e && e.message || e)); }
}

// OFB-2 (broad-scan 2026-11-09, Batch 7): the two tabs every per-call surface
// degrades to when Neon is down. Nothing watched them: a stale copy, a tab an
// interrupted export left out of date order (OFB-1), or an export trigger that
// was never installed was discovered DURING the outage, when the dashboard was
// already serving it. cdr-report's triggers are not this project's to list, so
// the trigger's proof of life is its `inboundExport` / `outboundExport`
// Pipeline Health row. Sheet-only reads (a bounded date-column tail + grid
// metadata), so the rows render in the fast half and mid-outage.
var HEALTH_FALLBACK_TABS_ = [
  { sheet: 'Inbound Calls',  key: 'fallback-inbound',  step: 'inboundExport',  item: '#49', menu: 'Inbound Calls Tab' },
  { sheet: 'Outbound Calls', key: 'fallback-outbound', step: 'outboundExport', item: '#50', menu: 'Outbound Calls Tab' },
];
var HEALTH_FALLBACK_TAIL_ROWS_ = 500;
// The export runs once a morning and the import can land after it, so the copy
// is routinely one workday behind the daily data; two is a missed run.
var HEALTH_FALLBACK_MAX_LAG_WORKDAYS_ = 1;

/** OFB-2: business days d with afterIso < d <= throughIso (weekends + company holidays skipped; capped). */
function healthWorkdaysAfter_(afterIso, throughIso) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(afterIso || ''));
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(String(throughIso || '')) || afterIso >= throughIso) return 0;
  var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1, 12);
  var n = 0;
  for (var i = 0; i < 400; i++) {
    var iso = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
    if (iso > throughIso) break;
    var dow = d.getDay();
    if (dow !== 0 && dow !== 6 && !(typeof isCompanyHoliday_ === 'function' && isCompanyHoliday_(iso))) n++;
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 12);
  }
  return n;
}

/**
 * OFB-2 (PURE): one outage-copy tab's Health verdict.
 * info: { sheet, item, menu, step, neonConfigured, exists, rows, latestIso,
 *         outOfOrder, anchorIso, lag, lastRun: {status, timestamp, notes}|null,
 *         scanRows, cells, capPct, spareCols }
 */
function healthFallbackTabVerdict_(info) {
  var where = 'CDR Report → CDR Tools → ' + info.menu;
  if (!info.exists && !info.neonConfigured) {
    // No Neon, no per-call capture: there is nothing for a copy to stand in for.
    return { status: 'muted', value: 'not in use (Neon not configured)', hint: '' };
  }
  if (!info.exists || !info.rows || !info.latestIso) {
    return { status: 'warn', value: !info.exists ? 'tab not found' : 'no dated rows',
      hint: 'There is no copy to fall back on: with Neon down, every surface that reads ' + info.sheet
        + ' has nothing to show. ' + where + ' → Refresh now, then Install daily export (Operator State '
        + info.item + ').' };
  }
  var size = info.rows + ' rows · ' + info.cells + ' cells (' + info.capPct + '% of the 10M cap)';
  var run = info.lastRun
    ? 'Last ' + info.step + ' run: ' + String(info.lastRun.status || '') + (info.lastRun.timestamp ? ' @ ' + info.lastRun.timestamp : '')
      + (String(info.lastRun.status || '').toLowerCase() === 'failure' && info.lastRun.notes ? ' — ' + info.lastRun.notes : '') + '.'
    : 'No ' + info.step + ' run in the last ' + info.scanRows + ' Pipeline Health entries — the daily export is probably not installed ('
      + where + ' → Install daily export, Operator State ' + info.item + ').';
  var spare = info.spareCols > 0
    ? ' ' + info.spareCols + ' empty column(s) right of the data count against the cell cap on every row; the next export run removes them.'
    : '';
  if (info.outOfOrder) {
    return { status: 'warn', value: 'through ' + info.latestIso + ' · rows OUT OF DATE ORDER',
      hint: 'The outage readers read this tab from the bottom and stop early when an older date sits below a newer one, '
        + 'so they would serve the wrong rows. ' + where + ' → Refresh now re-sorts it before it connects, so it works '
        + 'with Neon down. ' + run };
  }
  if (info.anchorIso && info.lag > HEALTH_FALLBACK_MAX_LAG_WORKDAYS_) {
    return { status: 'warn',
      value: 'through ' + info.latestIso + ' · ' + info.lag + ' workdays behind the daily data (' + info.anchorIso + ')',
      hint: 'An outage today would serve per-call figures that stop at ' + info.latestIso + '. ' + run
        + ' A run that succeeds while the copy stays behind means Neon itself is behind — see the per-call capture rows above.' };
  }
  return { status: 'ok',
    value: 'through ' + info.latestIso + (info.lag === 1 ? ' (1 workday behind ' + info.anchorIso + ')' : '') + ' · ' + size,
    hint: run + ' Cells are rows × columns whether or not they hold anything; the keep window ('
      + (info.step === 'inboundExport' ? 'INBOUND' : 'OUTBOUND') + '_EXPORT_KEEP_DAYS in cdr-report, default 400 days) is what sets the rows.'
      + spare };
}

/** OFB-2: Health section -- the Neon-outage copies (reads ctx.phRows for the export runs). */
function healthFallbackTabRows_(add, ctx) {
  var label = function (t) { return 'Outage copy: ' + t.sheet + ' tab'; };
  var ss = null, anchorIso = null;
  try { ss = openSpreadsheet_(); } catch (eOpen) { ss = null; }
  // The anchor is the latest daily (DQE) date -- the 5-minute cached value the
  // header pill reads on every page load, so this is normally free.
  try {
    var latest = (typeof getLatestDataDate === 'function') ? getLatestDataDate() : null;
    anchorIso = /^\d{4}-\d{2}-\d{2}$/.test(String(latest || '')) ? String(latest) : null;
  } catch (eAnchor) { anchorIso = null; }
  HEALTH_FALLBACK_TABS_.forEach(function (t) {
    try {
      if (!ss) throw new Error('workbook unavailable');
      var info = { sheet: t.sheet, item: t.item, menu: t.menu, step: t.step,
                   neonConfigured: !!ctx.neonConfigured, exists: false, rows: 0, latestIso: null,
                   outOfOrder: false, anchorIso: anchorIso, lag: 0, lastRun: null,
                   scanRows: HEALTH_PIPELINE_SCAN_ROWS, cells: 0, capPct: 0, spareCols: 0 };
      var sh = ss.getSheetByName(t.sheet);
      if (sh) {
        info.exists = true;
        var lastRow = sh.getLastRow();
        info.rows = Math.max(0, lastRow - 1);
        info.cells = sh.getMaxRows() * sh.getMaxColumns();
        info.capPct = Math.round((info.cells / WORKBOOK_CELL_CAP_) * 1000) / 10;
        info.spareCols = Math.max(0, sh.getMaxColumns() - sh.getLastColumn());
        if (lastRow >= 2) {
          var start = Math.max(2, lastRow - HEALTH_FALLBACK_TAIL_ROWS_ + 1);
          var disp = sh.getRange(start, 1, lastRow - start + 1, 1).getDisplayValues();
          var prev = '';
          for (var i = 0; i < disp.length; i++) {
            // ncCellDateIso_ (NeonCoverage.gs) is the shared date-cell reader
            // the outage readers themselves use; the bare-ISO arm only serves
            // a selective-load suite.
            var raw = String(disp[i][0] == null ? '' : disp[i][0]).trim();
            var d = (typeof ncCellDateIso_ === 'function') ? ncCellDateIso_(raw)
                  : (/^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null);
            if (!d) continue;
            if (prev && d < prev) info.outOfOrder = true;
            prev = d;
            if (info.latestIso === null || d > info.latestIso) info.latestIso = d;
          }
        }
      }
      if (info.latestIso && anchorIso) info.lag = healthWorkdaysAfter_(info.latestIso, anchorIso);
      (ctx.phRows || []).some(function (r) {   // newest first
        if (r && r.step === t.step) { info.lastRun = { status: r.status, timestamp: String(r.timestamp || ''), notes: String(r.notes || '') }; return true; }
        return false;
      });
      var v = healthFallbackTabVerdict_(info);
      add('sheets', t.key, label(t), v.status, v.value, v.hint);
    } catch (e) { add('sheets', t.key, label(t), 'warn', 'probe failed', String(e && e.message || e)); }
  });
}

/** CH-4: Health section -- report usage + per-user rollup. */
function healthUsageRows_(add) {
  // ── Report usage (last 30 days) ─────────────────────────────────────
  // The consolidation / un-gating EVIDENCE the Report Usage telemetry
  // carve-out (INV-01) exists to provide, surfaced instead of asking the
  // operator to hand-pivot the sheet. Informational only (every row is
  // 'muted' -- usage is evidence, not a health state), busiest-first.
  try {
    var ru = computeReportUsageSummary_();
    var ruLabelDays = 'Report usage (last ' + REPORT_USAGE_SUMMARY_DAYS_ + ' days)';
    if (!ru.available) {
      add('usage', 'usage-none', ruLabelDays, 'muted', 'unavailable — ' + (ru.reason || 'unknown'));
    } else if (!ru.reports.length) {
      add('usage', 'usage-none', ruLabelDays, 'muted', 'no report opens recorded');
    } else {
      ru.reports.forEach(function (rep) {
        add('usage', 'usage-' + rep.report, rep.report, 'muted',
          rep.runs + ' run(s) · ' + rep.users + ' user(s)'
          + (rep.managerRuns ? ' · ' + rep.managerRuns + ' by managers' : ' · admin-only use')
          + ' · ' + rep.cacheHitPct + '% cache hits · last ' + (rep.lastUsed || '?'));
      });
      if (ru.clipped) {
        add('usage', 'usage-clipped', 'Usage scan window', 'muted',
          'scan capped at the newest ' + REPORT_USAGE_SCAN_CAP_ + ' rows — counts above understate the full '
          + REPORT_USAGE_SUMMARY_DAYS_ + '-day window');
      }
      // R19: per-user rows under their own section; the client renders the
      // section COLLAPSED behind its header (still just {key,section,...} rows,
      // so a stale client renders them flat rather than breaking).
      (ru.users || []).forEach(function (u) {
        add('users', 'user-' + u.email, u.email, 'muted',
          u.runs + ' open(s) · ' + (u.role || '?') + ' · last ' + (u.lastUsed || '?')
          + (u.top ? ' · ' + u.top : ''));
      });
    }
  } catch (e) { add('usage', 'usage-none', 'Report usage', 'warn', 'probe failed', String(e && e.message || e)); }
}

// -- UI surface toggles (R7 / G-3) ---------------------------------------------
// Admin-only editor for the `UI_FLAGS` Script Property: a curated set of
// client surfaces (Config.gs::UI_FLAG_SURFACES) that can be HIDDEN for all
// viewers while something is fixed/investigated. INV-01 config-path
// mitigations: assertAdmin_ + registry validation + LockService + a
// Logger.log audit line. Presentation-only — nothing here changes compute,
// caches, or auth gates; viewers pick a change up on their next page load.

/** Pure (unit-tested): comma-list/array → deduped, registry-valid key list. */
function uiFlagsSanitize_(raw, registry) {
  var keys = registry || UI_FLAG_SURFACES;
  var toks = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(',');
  var out = [], seen = {};
  for (var i = 0; i < toks.length; i++) {
    var k = String(toks[i] || '').trim().toLowerCase();
    if (k && Object.prototype.hasOwnProperty.call(keys, k) && !seen[k]) {
      seen[k] = true; out.push(k);
    }
  }
  return out;
}

/** Internal read (renderDashboard_ injection + the editor). Never throws. */
function getUiFlags_() {
  try {
    return uiFlagsSanitize_(PropertiesService.getScriptProperties().getProperty('UI_FLAGS'));
  } catch (e) { return []; }
}

/** Admin RPC: current flags + the registry (key → label) for the editor UI. */
function getUiFlags() {
  assertAdmin_();
  return { flags: getUiFlags_(), registry: UI_FLAG_SURFACES };
}

/** Admin RPC: replace the flag set. Unknown keys are dropped (tolerant). */
function saveUiFlags(req) {
  assertAdmin_();
  var lock = LockService.getScriptLock();
  lock.waitLock(10 * 1000);
  try {
    var clean = uiFlagsSanitize_((req && req.flags) || []);
    var props = PropertiesService.getScriptProperties();
    if (clean.length) props.setProperty('UI_FLAGS', clean.join(','));
    else props.deleteProperty('UI_FLAGS');
    Logger.log('saveUiFlags: %s set UI_FLAGS=%s',
      Session.getActiveUser().getEmail(), clean.join(',') || '(none)');
    return { flags: clean };
  } finally {
    try { lock.releaseLock(); } catch (e) { /* best-effort */ }
  }
}

// -- Report pauses (RP-1 / Operator State #99) ---------------------------------
// Admin-only editor for REPORTS_PAUSED / REPORTS_PAUSED_NOTE (Config.gs has the
// rule and the reader). Same discipline as the UI toggles above: assertAdmin_ +
// registry validation + LockService + a Logger audit line; an empty set deletes
// the property. Unlike UI_FLAGS this one IS enforced on the server: the report
// resolvers, the Overview strip and the agent panel read reportPausedFor_.

/** Admin RPC: what is paused, the note, and the registry (key -> label). */
function getReportPauses() {
  assertAdmin_();
  var cur = getReportPauses_();
  return { keys: cur.keys, note: cur.note, registry: REPORT_PAUSE_KEYS,
           noteMax: REPORT_PAUSE_NOTE_MAX_ };
}

/** Admin RPC: replace the paused set and the note. Unknown keys are dropped. */
function saveReportPauses(req) {
  assertAdmin_();
  var lock = LockService.getScriptLock();
  lock.waitLock(10 * 1000);
  try {
    var keys = reportPausesSanitize_((req && req.keys) || []);
    var note = reportPauseNoteSanitize_(req && req.note);
    var props = PropertiesService.getScriptProperties();
    if (keys.length) props.setProperty('REPORTS_PAUSED', keys.join(','));
    else props.deleteProperty('REPORTS_PAUSED');
    if (note) props.setProperty('REPORTS_PAUSED_NOTE', note);
    else props.deleteProperty('REPORTS_PAUSED_NOTE');
    REPORT_PAUSES_MEMO_ = null;   // this execution now reads the new set
    Logger.log('saveReportPauses: %s set REPORTS_PAUSED=%s note=%s',
      Session.getActiveUser().getEmail(), keys.join(',') || '(none)', note ? JSON.stringify(note) : '(none)');
    return { keys: keys, note: note };
  } finally {
    try { lock.releaseLock(); } catch (e) { /* best-effort */ }
  }
}

// -- Released to managers (BRF-1 / Operator State #100) ------------------------
// The Insights brief's release switch (INSIGHTS_BRIEF_MANAGERS; Config.gs has
// the reader). Same discipline as the pause editor above: assertAdmin_ +
// LockService + a Logger audit line; off deletes the property. Presentation
// only: managers pick it up on their next page load.

/** Admin RPC: whether the Insights brief is released to managers. */
function getInsightsBriefRelease() {
  assertAdmin_();
  return { enabled: insightsBriefManagersEnabled_() };
}

/** Admin RPC: release (or withdraw) the Insights brief for managers. */
function saveInsightsBriefRelease(req) {
  assertAdmin_();
  var on = !!(req && req.enabled === true);
  var lock = LockService.getScriptLock();
  lock.waitLock(10 * 1000);
  try {
    var props = PropertiesService.getScriptProperties();
    if (on) props.setProperty(INSIGHTS_BRIEF_MANAGERS_PROP_, 'true');
    else props.deleteProperty(INSIGHTS_BRIEF_MANAGERS_PROP_);
    Logger.log('saveInsightsBriefRelease: %s set INSIGHTS_BRIEF_MANAGERS=%s',
      Session.getActiveUser().getEmail(), on ? 'true' : '(off)');
    return { enabled: on };
  } finally {
    try { lock.releaseLock(); } catch (e) { /* best-effort */ }
  }
}

// -- Report Usage summary ------------------------------------------------------

var REPORT_USAGE_SUMMARY_DAYS_ = 30;   // aggregation window
// Bounded tail read (the F-20 / DRIFT_LOG_SCAN_CAP discipline): the sheet is
// append-only and grows with every report open, so an unbounded read would
// eventually blow the Health page's budget. 5000 rows comfortably covers 30
// days at current traffic; if it ever clips the window, the summary says so.
var REPORT_USAGE_SCAN_CAP_ = 5000;
// R19: per-user rows returned to the Health page's expandable "User activity"
// section, busiest-first. ~20 real users today; 40 leaves headroom without
// letting the payload grow unbounded.
var REPORT_USAGE_USER_CAP_ = 40;

/**
 * Aggregates the Report Usage telemetry sheet (Util.gs::logReportUsage_,
 * schema REPORT_USAGE_HEADERS: Timestamp | Report | Department | Role |
 * Email | Cache Hit) over the last REPORT_USAGE_SUMMARY_DAYS_ days.
 *
 * Returns { available, reason? , reports: [{ report, runs, users,
 * managerRuns, cacheHitPct, lastUsed }], rowsInWindow, clipped } with
 * reports sorted busiest-first. `managerRuns` is the number the
 * un-gating decisions care about: a vetted-gated report (Inbound /
 * Direct) shows admin-only use by construction, while a candidate for
 * retirement shows near-zero manager traffic. `clipped` is true when
 * the scan cap cut into the window (oldest scanned row is younger than
 * the window floor), i.e. the counts are a floor, not the total.
 */
function computeReportUsageSummary_() {
  var ss = openSpreadsheet_();
  var sheet = ss.getSheetByName(SHEETS.REPORT_USAGE);
  if (!sheet) return { available: false, reason: 'Report Usage sheet missing — re-run setup() (Operator State #6)' };
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return { available: true, reports: [], rowsInWindow: 0, clipped: false };

  var count = Math.min(lastRow - 1, REPORT_USAGE_SCAN_CAP_);
  var start = lastRow - count + 1;
  var vals = sheet.getRange(start, 1, count, 6).getValues();
  var floor = new Date();
  floor.setDate(floor.getDate() - REPORT_USAGE_SUMMARY_DAYS_);

  var tz = Session.getScriptTimeZone();
  var byReport = {};
  var byUser = {};   // R19: per-user rollup for the Health page's expandable section
  var rowsInWindow = 0;
  for (var i = 0; i < vals.length; i++) {
    var ts = vals[i][0];
    if (!(ts instanceof Date)) ts = new Date(ts);
    if (isNaN(ts.getTime()) || ts < floor) continue;
    rowsInWindow++;
    var rep = String(vals[i][1] || '') || '(unknown)';
    var b = byReport[rep];
    if (!b) b = byReport[rep] = { report: rep, runs: 0, hits: 0, managerRuns: 0, userSet: {}, last: null };
    b.runs++;
    if (String(vals[i][5] || '').toUpperCase() === 'TRUE') b.hits++;
    if (String(vals[i][3] || '').toLowerCase() === 'manager') b.managerRuns++;
    var email = String(vals[i][4] || '').toLowerCase();
    if (email) b.userSet[email] = true;
    if (!b.last || ts > b.last) b.last = ts;
    if (email) {
      var u = byUser[email];
      if (!u) u = byUser[email] = { email: email, role: '', runs: 0, byReport: {}, last: null };
      u.runs++;
      u.byReport[rep] = (u.byReport[rep] || 0) + 1;
      if (!u.last || ts > u.last) {   // role as of the LAST-seen row (grants change)
        u.last = ts;
        u.role = String(vals[i][3] || '');
      }
    }
  }

  // Clipped = the cap dropped older rows AND the oldest row we DID scan is
  // already inside the window (so in-window rows were cut off below it).
  var clipped = false;
  if (count < lastRow - 1 && vals.length) {
    var oldest = vals[0][0];
    if (!(oldest instanceof Date)) oldest = new Date(oldest);
    clipped = !isNaN(oldest.getTime()) && oldest >= floor;
  }

  var reports = Object.keys(byReport).map(function (k) {
    var b = byReport[k];
    return {
      report: b.report,
      runs: b.runs,
      users: Object.keys(b.userSet).length,
      managerRuns: b.managerRuns,
      cacheHitPct: b.runs ? Math.round((b.hits / b.runs) * 100) : 0,
      lastUsed: b.last ? Utilities.formatDate(b.last, tz, 'yyyy-MM-dd') : null,
    };
  }).sort(function (a, b) { return b.runs - a.runs || (a.report < b.report ? -1 : 1); });

  // R19: per-user activity, busiest-first, each with a "top reports" digest
  // (top 3 by count). Capped so a big org can't bloat the payload.
  var users = Object.keys(byUser).map(function (k) {
    var u = byUser[k];
    var top = Object.keys(u.byReport)
      .sort(function (a, b) { return u.byReport[b] - u.byReport[a] || (a < b ? -1 : 1); })
      .slice(0, 3)
      .map(function (rep) { return rep + ' ' + u.byReport[rep]; })
      .join(', ');
    return {
      email: u.email,
      role: u.role,
      runs: u.runs,
      top: top,
      lastUsed: u.last ? Utilities.formatDate(u.last, tz, 'yyyy-MM-dd') : null,
    };
  }).sort(function (a, b) { return b.runs - a.runs || (a.email < b.email ? -1 : 1); })
    .slice(0, REPORT_USAGE_USER_CAP_);

  return { available: true, reports: reports, users: users, rowsInWindow: rowsInWindow, clipped: clipped };
}

// -- Client-error beacon (R19) -------------------------------------------------
// The push complement to the read-only rows above: when a signed-in user's
// browser hits an uncaught error or a top-level load failure, the client
// calls reportClientIssue and the admins get an email IMMEDIATELY -- the
// owner should not learn about a broken page from a manager's hallway
// report. INV-01: public but writes NO spreadsheet state (email + CacheService
// throttle counters + Logger only). Abuse/looping is bounded three ways:
// the client sends each error signature once per session (max 6 total), the
// server emails each signature at most once per CLIENT_ISSUE_SIG_TTL_SEC,
// and a fixed 6 h CacheService window caps total emails so a rendering loop
// on 14 managers' machines costs at most CLIENT_ISSUE_WINDOW_CAP_ emails.
// Throttled reports still Logger.log, so the Executions panel has the tail.

var CLIENT_ISSUE_MSG_CAP_ = 600;
var CLIENT_ISSUE_STACK_CAP_ = 1800;
var CLIENT_ISSUE_SIG_TTL_SEC = 1800;    // one email per distinct error / 30 min
var CLIENT_ISSUE_WINDOW_CAP_ = 15;      // max emails per FIXED 6 h window (ENG-5)
// AC-6 (broad-scan 2026-10-01): ONE signed-in user could spend the whole window
// -- 15 distinct crafted messages from devtools -- and every real error from
// everyone else went Logger-only for 6 h. Each user gets at most this many of
// the window's emails; past it their reports are logged, not emailed, and do
// not count against the shared window.
var CLIENT_ISSUE_USER_CAP_ = 5;
// ENG-5 (broad-scan 2026-10-12): the window is FIXED, stamped at its first
// email. Every put used to re-arm a full 6 h TTL on the counters, so a steady
// trickle never let the window close -- "per 6 h" was really "since the last
// quiet 6 h". Counters now expire with their window (TTL = time left in it),
// and the per-user key carries the window start so a new window starts every
// user at zero.
var CLIENT_ISSUE_WINDOW_SEC_ = 21600;
function clientIssueWindow_(cache) {
  var now = Date.now();
  var start = Number(cache.get('cissue:start') || 0);
  if (!start || now - start >= CLIENT_ISSUE_WINDOW_SEC_ * 1000 || start > now) {
    start = now;
    cache.put('cissue:start', String(start), CLIENT_ISSUE_WINDOW_SEC_);
    try { cache.remove('cissue:count'); cache.remove('cissue:capat'); } catch (e) { /* expiring anyway */ }
  }
  return { start: start, ttl: Math.max(1, Math.ceil((start + CLIENT_ISSUE_WINDOW_SEC_ * 1000 - now) / 1000)) };
}

function reportClientIssue(payload) {
  var user = resolveUser_(Session.getActiveUser().getEmail());
  if (!user || user.role === 'none') throw new Error('Not authorized.');
  var p = payload || {};
  var kind = String(p.kind || 'error').slice(0, 40);
  var msg = String(p.message || '').slice(0, CLIENT_ISSUE_MSG_CAP_);
  if (!msg) return { ok: false };
  var stack = String(p.stack || '').slice(0, CLIENT_ISSUE_STACK_CAP_);
  var route = String(p.route || '').slice(0, 120);
  var ua = String(p.ua || '').slice(0, 220);

  var sig = kind + '|' + msg.slice(0, 120);
  var sigKey = 'cissue:sig:' + Utilities.base64Encode(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, sig)).slice(0, 24);
  var cache = CacheService.getScriptCache();
  var emailed = false;
  var userCapped = false;
  try {
    // F32 (broad-scan 2026-11-10): DECIDE and RESERVE under the script lock,
    // SEND after it. The signature throttle, the per-user cap and the window
    // cap were each read, then written only after the email went out -- so
    // parallel reports all read the same counts and all sent. Now one short
    // locked step reads the three, decides, and writes the reservation; the
    // emails follow outside the lock. A send that then fails has still used
    // its slot, which is the safe direction for a quota guard.
    var plan = withQuotaGuardLock_(function () {
      var seen = cache.get(sigKey);
      var win = clientIssueWindow_(cache);   // ENG-5
      // AC-6: the per-user sub-cap, checked before the shared window.
      var userKey = 'cissue:user:' + Utilities.base64Encode(
        Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(user.email || '').toLowerCase())).slice(0, 24)
        + ':' + win.start;
      var userCount = parseInt(cache.get(userKey) || '0', 10) || 0;
      var out = { send: false, capAt: '', userCapped: false };
      if (!seen && userCount >= CLIENT_ISSUE_USER_CAP_) { out.userCapped = true; seen = 'user-capped'; }
      var count = parseInt(cache.get('cissue:count') || '0', 10) || 0;
      if (!seen && count >= CLIENT_ISSUE_WINDOW_CAP_ && !cache.get('cissue:capat')) {
        // O-11 (broad-scan 2026-09-17): the cap used to close silently -- a
        // broken deploy hits 15 distinct signatures in minutes, and every NEW
        // signature after that was Logger-only for 6 h with nothing telling the
        // admin the window was suppressed rather than quiet. ONE "cap reached"
        // note per window (the marker shares the count's TTL), and the Health
        // page's client-beacon row reads the same marker.
        out.capAt = new Date().toISOString();
        cache.put('cissue:capat', out.capAt, win.ttl);   // ENG-5: closes with the window
      }
      if (!seen && count < CLIENT_ISSUE_WINDOW_CAP_) {
        out.send = true;
        cache.put(sigKey, '1', CLIENT_ISSUE_SIG_TTL_SEC);
        cache.put('cissue:count', String(count + 1), win.ttl);   // ENG-5: never re-arms the window
        cache.put(userKey, String(userCount + 1), win.ttl);       // AC-6
      }
      return out;
    });
    userCapped = plan.userCapped;
    if (plan.capAt) {
      var capAt = plan.capAt;
      try {
        var capTo = getAdminEmails_().join(',');
        if (capTo) {
          sendAppEmail_({
            to: capTo,
            subject: '[Dashboard] Client-issue beacon cap reached — further errors suppressed for ~6 h',
            notice: {
              tone: 'warn', kicker: 'Admin notice · Client issue', title: 'Beacon cap reached',
              subtitle: CLIENT_ISSUE_WINDOW_CAP_ + ' distinct client errors emailed in one 6 h window',
              tiles: [{ label: 'Cap', value: String(CLIENT_ISSUE_WINDOW_CAP_), sub: 'emails per 6 h' },
                      { label: 'Reached at', value: capAt },
                      { label: 'Latest', value: kind, sub: user.email, tone: 'warn' }],
              callout: { kicker: 'What it means', html: 'New client errors are now logged but NOT emailed until the window '
                + 'expires. A burst this size usually means one broken deploy, not fifteen bugs -- check the '
                + 'Executions log (reportClientIssue) for the tail and the Health page\'s client-beacon row.', tone: 'warn' },
              ctaUrl: appDashUrl_('#/admin/health'), ctaLabel: 'Open System Health',
              footerHtml: 'Sent once per window by the client-error beacon (R19 / O-11).',
            },
            body: 'The client-issue beacon reached its cap of ' + CLIENT_ISSUE_WINDOW_CAP_ + ' emails per 6 h at '
              + capAt + '. Further client errors are logged (reportClientIssue) but not emailed until the window expires.',
          });
        }
      } catch (ce) { /* best-effort */ }
    }
    if (plan.send) {
      var to = getAdminEmails_().join(',');
      if (to) {
        sendAppEmail_({
          to: to,
          subject: '[Dashboard] Client issue — ' + kind + ' (' + user.email + ')',
          notice: {
            tone: 'warn', kicker: 'Admin notice · Client issue', title: 'A browser reported a client-side issue',
            subtitle: kind + ' · ' + user.email,
            tiles: [{ label: 'User', value: user.email, sub: user.role },
                    { label: 'Page', value: route || '(unknown)' },
                    { label: 'Kind', value: kind, tone: 'warn' }],
            mono: { title: 'Message', text: msg + (stack ? '\n\n' + stack : '') },
            outro: (ua ? 'Browser: ' + appEsc_(ua) + '<br>' : '')
              + 'Repeats of this error are throttled for 30 minutes; the full tail is in the Apps Script Executions log (reportClientIssue).',
            ctaUrl: appDashUrl_('#/admin/health'), ctaLabel: 'Open System Health',
            footerHtml: 'Sent by the client-error beacon (R19); at most ' + CLIENT_ISSUE_WINDOW_CAP_ + ' per 6 h window.',
          },
          body: 'A user\'s browser reported a client-side issue.\n\n'
            + 'User:  ' + user.email + ' (' + user.role + ')\n'
            + 'Page:  ' + (route || '(unknown)') + '\n'
            + 'Kind:  ' + kind + '\n'
            + 'Time:  ' + new Date().toISOString() + '\n\n'
            + 'Message:\n' + msg + '\n\n'
            + (stack ? 'Stack:\n' + stack + '\n\n' : '')
            + (ua ? 'Browser: ' + ua + '\n\n' : '')
            + 'Repeats of this error are throttled for 30 minutes; the full tail '
            + 'is in the Apps Script Executions log (reportClientIssue).',
        });
        emailed = true;
      }
    }
  } catch (e) { /* best-effort -- the beacon must never error back into the client */ }
  Logger.log('reportClientIssue [%s] %s %s: %s%s', kind, user.email, route, msg,
    emailed ? '' : (userCapped ? ' (per-user cap -- not emailed, AC-6)' : ' (throttled/not emailed)'));
  return { ok: true, emailed: emailed };
}

// -- Live presence -------------------------------------------------------------
// Owner request: "see who is using the app live -- could allow timing of
// rollouts easier/less jarring." Both clients (the dashboard and the agent
// app) send a heartbeat on load and every ~2.5 min while their tab is
// VISIBLE; the Health page's "Active now" section reads the map back.
// INV-01-clean: CacheService only -- no sheet, no Neon, nothing durable.
// The map is read-modify-write WITHOUT a lock: two concurrent beats can
// lose one entry for a cycle, which the next heartbeat heals -- presence
// is a live glance, not a record, so lossy-but-cheap is the right trade.
// Gate: any signed-in role (agents included -- the rollout-timing question
// covers the agent app too), mirroring reportClientIssue's signed-in gate;
// role 'none' is rejected.

// H3: the Apps Script installable-trigger cap (per user per script) and the
// Health row's warn threshold (three of headroom -- see the trg-quota row).
var TRIGGER_QUOTA_ = 20;
var TRIGGER_QUOTA_WARN_AT_ = 17;

var PRESENCE_CACHE_KEY_ = 'presence:v1';
var PRESENCE_CACHE_TTL_SEC_ = 1800;   // the map itself survives 30 min of total silence
var PRESENCE_PRUNE_SEC_ = 900;        // entries older than 15 min are dropped on every beat
var PRESENCE_ACTIVE_SEC_ = 360;       // "active now" = a beat within ~6 min (2 heartbeats + slack)
var PRESENCE_MAX_USERS_ = 100;        // hard cap keeps the cache value bounded (~60B/entry)

function recordPresence(req) {
  var user = resolveUser_(Session.getActiveUser().getEmail());
  if (!user || user.role === 'none') throw new Error('Not authorized.');
  try {
    var cache = CacheService.getScriptCache();
    var map = {};
    try { map = JSON.parse(cache.get(PRESENCE_CACHE_KEY_) || '{}') || {}; } catch (eJ) { map = {}; }
    var now = Math.floor(Date.now() / 1000);
    map[user.email] = { t: now, role: user.role, page: String((req && req.page) || '').slice(0, 40) };
    var emails = Object.keys(map).filter(function (em) {
      var e = map[em];
      return e && typeof e.t === 'number' && (now - e.t) <= PRESENCE_PRUNE_SEC_;
    });
    emails.sort(function (a, b) { return map[b].t - map[a].t; });   // newest-first, cap drops the stalest
    var kept = {};
    emails.slice(0, PRESENCE_MAX_USERS_).forEach(function (em) { kept[em] = map[em]; });
    cache.put(PRESENCE_CACHE_KEY_, JSON.stringify(kept), PRESENCE_CACHE_TTL_SEC_);
  } catch (e) { /* best-effort -- a presence hiccup must never surface to a client */ }
  // Update-notice piggyback: return the server's CURRENT build stamp so the
  // client can compare it against the stamp baked into its page at load
  // (window.__BUILD_STAMP__) and show a "new version — refresh when
  // convenient" notice on mismatch. RPCs from an already-open page execute
  // the deployment's CURRENT version, so after a redeploy this diverges from
  // the load-time stamp within one heartbeat (~2.5 min). typeof-guarded like
  // the Health page's build-stamp row: '' when BuildStamp.gs is absent, and
  // the client suppresses on an empty side, so a pre-E3 deployment never
  // false-fires.
  return {
    ok: true,
    stamp: (typeof BUILD_STAMP_ === 'string' && BUILD_STAMP_) ? BUILD_STAMP_ : '',
  };
}

/** Read side (Health page). Active entries only, freshest-first. Never throws to empty. */
function readPresence_() {
  var out = [];
  try {
    var map = JSON.parse(CacheService.getScriptCache().get(PRESENCE_CACHE_KEY_) || '{}') || {};
    var now = Math.floor(Date.now() / 1000);
    Object.keys(map).forEach(function (em) {
      var e = map[em];
      if (e && typeof e.t === 'number' && (now - e.t) <= PRESENCE_ACTIVE_SEC_) {
        out.push({ email: em, role: String(e.role || '?'), page: String(e.page || ''), ageSec: now - e.t });
      }
    });
    out.sort(function (a, b) { return a.ageSec - b.ageSec; });
  } catch (e) { /* best-effort */ }
  return out;
}
