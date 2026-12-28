/**
 * Dept Config -- admin-authored, no-redeploy overrides for the three
 * per-dept maps that historically lived as frozen constants in
 * Config.gs / CompanyOverview.gs:
 *
 *   DEPT_QCD_QUEUES    -> dept's QCD queue names (the documented
 *                         footgun: a typo'd `A_Q_*` name renders an
 *                         empty QCD modal with no error).
 *   OVERVIEW_PARENT_OF -> sub-queue nesting on the Overview grid (a
 *                         key that doesn't match a DO NOT EDIT! header
 *                         byte-for-byte silently renders the child as
 *                         a standalone tile).
 *   TEAM_AVG_EXCLUDES  -> agents dropped from a dept's Individual
 *                         Report team average.
 *   DEPT_QUEUE_EXT_OVERRIDES -> queue extensions that count as this
 *                         dept's for scope/sentinel matching (replaces
 *                         the data-derived fallback when set).
 *
 * Before this engine, wiring a new dept/sub-queue meant editing a
 * constant + `clasp push -f` + a new deployment version, with no
 * validation and no review for the silent-failure modes above.
 *
 * After: admins open the Dept Config modal, pick from auto-discovered
 * queue names + real dept headers, and save to the `Dept Config`
 * sheet. The accessors below layer the sheet OVER the constants so
 * the change takes effect on the next request (after the relevant
 * cache TTL) with no redeploy.
 *
 * OVERRIDE SEMANTICS (uniform + deliberately safe):
 *   For a dept with an Active `Dept Config` row, each NON-EMPTY field
 *   overrides the matching constant for that dept; an EMPTY field
 *   falls back to the constant. So adding a row to set just the
 *   Overview Parent will not accidentally wipe the dept's QCD queues.
 *   The one thing you cannot do via the sheet is CLEAR a constant
 *   entry (constants seed the legacy depts; clearing one is a rare
 *   code edit). New depts have no constant, so the sheet fully
 *   defines them.
 *
 * NON-BREAKING ON PRE-SETUP INSTALLS:
 *   `readDeptConfigRows_` is best-effort -- a missing `Dept Config`
 *   sheet (setup() not yet re-run) yields an empty config and every
 *   accessor falls straight through to the frozen constant. Behavior
 *   is byte-identical to pre-feature until an admin saves a row.
 *
 * SECURITY MODEL (INV-01):
 *   This is a CONFIG write path, not a data-mutation path -- it never
 *   touches DQE Historical Data. Per INV-01 a config/creation path
 *   needs `assertAdmin_()` at minimum; every public callable here
 *   starts with it. We additionally validate inputs (the whole point)
 *   and serialize writes with `LockService`, and stamp Updated By /
 *   Updated At into the row for a lightweight audit trail. The read
 *   accessors (trailing underscore, RPC-unreachable) carry no admin
 *   gate -- they're called from manager-facing read paths (QCD report,
 *   Overview, Individual Report).
 *
 * Public entries (all admin-only, callable via google.script.run):
 *   getDeptConfigInit() ->
 *     { departments, rosterByDept, effective, rows, discoveredQueues,
 *       unmappedCount, spreadsheetUrl }
 *   saveDeptConfig({ dept, qcdQueues, overviewParent, teamAvgExcludes,
 *                    queueExtOverrides, active, notes }) -> { saved: true }
 *   removeDeptConfig({ dept }) -> { removed: N }   // soft (Active=FALSE)
 */

// Lookback window for queue auto-discovery + known-queue validation.
// Matches the Orphan Fix scan horizon so both admin tools reason over
// the same recent history.
const DEPT_CONFIG_QUEUE_LOOKBACK_DAYS = 180;
const DEPT_CONFIG_MAX_FIELD_LENGTH = 1000;

// Per-execution memo of the parsed Dept Config rows. Apps Script
// resets globals between executions, so this is request-scoped: one
// sheet read per execution no matter how many accessor calls fire
// (getCompanyOverview alone calls getDeptQcdQueues_ ~14x). Cleared
// after a write so a save+re-read within one execution sees fresh
// rows.
var DEPT_CONFIG_ROWS_MEMO_ = null;

// -- Read accessors (RPC-unreachable; layered over the constants) --

/**
 * C2 cutover switch: where Dept Config is read+written. `CONFIG_SOURCE`
 * Script Property = 'sheet' (default) | 'neon'. Unset / anything other than
 * 'neon' -> sheet, so behavior is byte-identical to pre-C2 until an admin
 * flips it (after backfillDeptConfigToNeon + compareDeptConfigSources parity).
 */
function getConfigSource_() {
  try {
    const v = (PropertiesService.getScriptProperties().getProperty('CONFIG_SOURCE') || 'sheet')
                .toLowerCase().trim();
    return v === 'neon' ? 'neon' : 'sheet';
  } catch (e) { return 'sheet'; }
}

/**
 * Reads + parses the Dept Config rows once per execution, from the ACTIVE
 * source (Neon when CONFIG_SOURCE=neon, else the sheet). The Neon path falls
 * back to the sheet on any error/unreachable so a flip is safe + reversible.
 * Returns an array of { dept, qcdQueues[], overviewParent, teamAvgExcludes[],
 * queueExtOverrides[], active, updatedBy, updatedAt, notes, inboundAliases[] }.
 * Best-effort: failure returns [] so callers fall back to the frozen constants.
 */
function readDeptConfigRows_() {
  if (DEPT_CONFIG_ROWS_MEMO_) return DEPT_CONFIG_ROWS_MEMO_;
  let out = null;
  DEPT_CONFIG_FELL_BACK_ = false;
  if (getConfigSource_() === 'neon') {
    out = neonReadDeptConfigRows_();   // null on error/unreachable -> fall through
    if (out === null) {
      // RUN-10: under CONFIG_SOURCE=neon the sheet is no longer written, so
      // this fallback can serve mappings that are out of date. Said in the
      // log and on the Health page's config-source row (deptConfigFellBack_).
      DEPT_CONFIG_FELL_BACK_ = true;
      Logger.log('readDeptConfigRows_: CONFIG_SOURCE=neon but the Neon read failed -- using the Dept Config SHEET, '
        + 'which may be out of date.');
    }
  }
  if (out === null) out = sheetReadDeptConfigRows_();
  DEPT_CONFIG_ROWS_MEMO_ = out;
  return out;
}
var DEPT_CONFIG_FELL_BACK_ = false;
function deptConfigFellBack_() { return DEPT_CONFIG_FELL_BACK_ === true; }

// R8-C4: per-execution flag distinguishing "config sheet ABSENT / empty"
// (the documented INV-54 constants-fallback, regression-safe) from "the
// sheet read ERRORED" (a transient 'Service Spreadsheets timed out' etc.).
// Both fall back to constants so the request still serves -- but an ERRORED
// read means the served payload may be missing real sheet overrides (a
// sheet-mapped dept loses its QCD queues entirely), and the 6 h report
// caches would amplify that transient into hours of wrong config.
// The QCD-embedding cache-put sites consult deptConfigReadFailed_() and
// skip the put, so the next request (with a healthy read) recomputes.
var DEPT_CONFIG_READ_FAILED_ = false;
function deptConfigReadFailed_() { return DEPT_CONFIG_READ_FAILED_; }

/** Sheet reader (the legacy/default source). Always returns an array. */
function sheetReadDeptConfigRows_() {
  const out = [];
  DEPT_CONFIG_READ_FAILED_ = false;
  try {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.DEPT_CONFIG);
    if (sheet) {
      const lastRow = sheet.getLastRow();
      if (lastRow >= 2) {
        const rows = sheet
          .getRange(2, 1, lastRow - 1, DEPT_CONFIG_HEADERS.length)
          .getValues();
        for (let i = 0; i < rows.length; i++) {
          const dept = String(rows[i][0] || '').trim();
          if (!dept) continue;
          out.push({
            dept:              dept,
            qcdQueues:         dcParseList_(rows[i][1]),
            overviewParent:    String(rows[i][2] || '').trim(),
            teamAvgExcludes:   dcParseList_(rows[i][3]),
            queueExtOverrides: dcParseList_(rows[i][4]),
            active:            dcIsActive_(rows[i][5]),
            updatedBy:         String(rows[i][6] || ''),
            updatedAt:         rows[i][7] instanceof Date
                                 ? Utilities.formatDate(rows[i][7], TZ, 'yyyy-MM-dd HH:mm')
                                 : String(rows[i][7] || ''),
            notes:             String(rows[i][8] || ''),
            // Appended at the end (col 10 / idx 9); undefined on pre-existing
            // 9-col rows -> dcParseList_ yields [].
            inboundAliases:    dcParseList_(rows[i][9]),
            // Appended after inboundAliases (col 11 / idx 10); undefined on
            // pre-existing 10-col rows -> dcParseList_ yields [].
            finalDeptLabels:   dcParseList_(rows[i][10]),
          });
        }
      }
    }
  } catch (e) {
    // Best-effort: leave `out` empty so constants win -- but flag the
    // ERROR (R8-C4) so QCD-embedding cache puts skip pinning this
    // request's constant-only view for the TTL. Absent-sheet installs
    // never reach this catch (getSheetByName returning null is handled
    // above), so pre-setup() behavior is unchanged.
    DEPT_CONFIG_READ_FAILED_ = true;
    Logger.log('sheetReadDeptConfigRows_: read errored -- serving constants uncached: '
      + (e && e.message ? e.message : e));
  }
  return out;
}

/** Lazily create the dept_config table (no setup() change needed). */
function ensureDeptConfigTable_(conn) {
  const ddl = conn.createStatement();
  ddl.execute('CREATE TABLE IF NOT EXISTS dept_config ('
    + 'department text PRIMARY KEY, qcd_queues text, overview_parent text, '
    + 'team_avg_excludes text, queue_ext_overrides text, '
    + 'active boolean NOT NULL DEFAULT true, updated_by text, '
    + 'updated_at timestamptz DEFAULT now(), notes text, inbound_aliases text, '
    + 'final_dept_labels text)');
  // Appended after the table shipped -- idempotent add so an existing
  // dept_config upgrades in place (the CREATE above only fires on a fresh DB).
  ddl.execute('ALTER TABLE dept_config ADD COLUMN IF NOT EXISTS final_dept_labels text');
  ddl.close();
}

// EGC-8 (cycle 262, scan F62): under CONFIG_SOURCE=neon this reader runs in
// nearly every request, and each one sent the CREATE and the ALTER first --
// two round trips, and an ALTER ... ADD COLUMN IF NOT EXISTS takes an
// exclusive lock even when the column is there. The AC-5 shape: once per
// DC_SCHEMA_TTL_S_ across requests, through a cache flag set only after the
// DDL succeeded. Bump the version when a column is added. The WRITE paths
// (a save, a deactivate, the backfill) still run it every time.
var DC_SCHEMA_KEY_ = 'dcSchema:v1:final_dept_labels';
var DC_SCHEMA_TTL_S_ = 6 * 3600;
function ensureDeptConfigTableOnce_(conn) {
  var cache = null;
  try { cache = CacheService.getScriptCache(); } catch (e) { cache = null; }
  try { if (cache && cache.get(DC_SCHEMA_KEY_)) return; } catch (e) { /* re-check */ }
  ensureDeptConfigTable_(conn);
  try { if (cache) cache.put(DC_SCHEMA_KEY_, '1', DC_SCHEMA_TTL_S_); } catch (e) { /* best-effort */ }
}

/**
 * Neon reader: one json_agg fetch from dept_config, normalized to the SAME
 * shape sheetReadDeptConfigRows_ returns (list cols stored as the same
 * comma-joined text + parsed by dcParseList_, so parity is exact). Returns
 * null on unreachable/error so readDeptConfigRows_ falls back to the sheet.
 */
function neonReadDeptConfigRows_() {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    ensureDeptConfigTableOnce_(conn);
    const sql = "SELECT COALESCE(json_agg(t ORDER BY t.department), '[]')::text AS j FROM ("
      + "SELECT department, qcd_queues, overview_parent, team_avg_excludes, queue_ext_overrides, "
      + "active, updated_by, to_char(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at, "
      + "notes, inbound_aliases, final_dept_labels FROM dept_config) t";
    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'config');   // OD-3
    rs.close(); stmt.close();
    const arr = JSON.parse(json || '[]');
    return arr.map(function (r) {
      return {
        dept:              String(r.department || '').trim(),
        qcdQueues:         dcParseList_(r.qcd_queues),
        overviewParent:    String(r.overview_parent || '').trim(),
        teamAvgExcludes:   dcParseList_(r.team_avg_excludes),
        queueExtOverrides: dcParseList_(r.queue_ext_overrides),
        active:            dcIsActive_(r.active),
        updatedBy:         String(r.updated_by || ''),
        updatedAt:         String(r.updated_at || ''),
        notes:             String(r.notes || ''),
        inboundAliases:    dcParseList_(r.inbound_aliases),
        finalDeptLabels:   dcParseList_(r.final_dept_labels),
      };
    }).filter(function (r) { return r.dept; });
  } catch (e) {
    Logger.log('neonReadDeptConfigRows_ failed (falling back to the sheet): ' + (e && e.message ? e.message : e));
    // EGC-8: a table or column that went missing is put back on the next read.
    try { CacheService.getScriptCache().remove(DC_SCHEMA_KEY_); } catch (ce0) { /* the TTL re-checks */ }
    return null;   // fall back to the sheet
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * dept -> parsed Active config row (FIRST active row wins on duplicate
 * dept -- A-3). Inactive rows are dropped so deactivating a row reverts the
 * dept to constant behavior.
 */
function getActiveDeptConfigMap_() {
  const map = {};
  readDeptConfigRows_().forEach(function (r) {
    // A-3 (the OPS-9 convention): FIRST active row wins on a duplicate dept,
    // matching sheetUpsertDeptConfigRow_'s edit-the-first-match semantics.
    // The old last-write-wins made modal saves silently ineffective on a
    // hand-edited duplicate: Save updated row 1, the stale later row stayed
    // in force, and the modal reported success. (Deactivate already handles
    // all copies; the Neon path is immune via its PK on department.)
    if (r.active && !(r.dept in map)) map[r.dept] = r;
  });
  return map;
}

/**
 * Effective QCD queue list for `dept`: the Active config row's
 * QCD Queues if non-empty, else DEPT_QCD_QUEUES[dept], else [].
 * This is the ONLY queue source queuesForDept_ (and through it every
 * QCD reader) should consult.
 */
function getDeptQcdQueues_(dept) {
  const cfg = getActiveDeptConfigMap_()[dept];
  if (cfg && cfg.qcdQueues.length) return cfg.qcdQueues.slice();
  const c = (typeof DEPT_QCD_QUEUES !== 'undefined') && DEPT_QCD_QUEUES[dept];
  return Array.isArray(c) ? c.slice() : [];
}

/**
 * Merged child->parent map for Overview sub-queue nesting: the
 * OVERVIEW_PARENT_OF constant seeded first, then each Active config
 * row with a non-empty Overview Parent overriding its dept's key.
 */
function getOverviewParentMap_() {
  const map = {};
  if (typeof OVERVIEW_PARENT_OF !== 'undefined') {
    Object.keys(OVERVIEW_PARENT_OF).forEach(function (k) { map[k] = OVERVIEW_PARENT_OF[k]; });
  }
  // CFG-1 (broad-scan 2026-10-12): the FIRST active row per dept decides, as
  // for every other field (A-3, getActiveDeptConfigMap_). Iterating every row
  // let a hand-added later duplicate win -- and this map widens manager ACCESS
  // (INV-38), so a stray "PAP -> Power" row granted Power's managers PAP's
  // agent-level data, while a modal save (which edits the first row) reported
  // success without removing the edge. An empty Overview Parent on that first
  // row falls back to the constant, like every other field.
  const active = getActiveDeptConfigMap_();
  Object.keys(active).forEach(function (dept) {
    if (active[dept].overviewParent) map[dept] = active[dept].overviewParent;
  });
  return map;
}

/**
 * `parent -> [children]`, inverted from `getOverviewParentMap_()`'s
 * `child -> parent` and filtered down to the edges that are SAFE to confer
 * data access on.
 *
 * Read-side validation is NOT redundant with `saveDeptConfig`'s (which already
 * rejects a self-parent, an unknown parent, and a cycle via
 * `dcWouldCreateParentCycle_`): the `Dept Config` SHEET can be hand-edited
 * outside the modal, the Neon `dept_config` table can be written by the
 * backfill, and `OVERVIEW_PARENT_OF` is a code constant. A malformed edge must
 * therefore fail CLOSED here rather than trusting the write path.
 *
 * Dropped edges, each of which would otherwise widen access on a config typo:
 *   - self-parent (`X -> X`)
 *   - an edge whose child or parent is not a real department
 *   - any edge that participates in a cycle (`A -> B -> A`): with the
 *     one-level expansion below a 2-cycle would grant each dept's manager the
 *     other dept, which is exactly the over-grant this guard exists to stop.
 */
function subQueueChildMap_() {
  const parentOf = getOverviewParentMap_();
  const real = {};
  getAllDepartments_().forEach(function (d) { real[d] = true; });

  const inCycle = function (start) {
    let cur = parentOf[start];
    const seen = {};
    while (cur) {
      if (cur === start) return true;
      if (seen[cur]) return true;   // pre-existing loop upstream
      seen[cur] = true;
      cur = parentOf[cur];
    }
    return false;
  };

  const out = {};
  Object.keys(parentOf).forEach(function (child) {
    const parent = parentOf[child];
    if (!parent || parent === child) return;
    if (!real[child] || !real[parent]) return;
    if (inCycle(child)) {
      Logger.log('subQueueChildMap_: dropping cyclic parent edge ' + child
        + ' -> ' + parent + ' (confers no access).');
      return;
    }
    if (!out[parent]) out[parent] = [];
    if (out[parent].indexOf(child) === -1) out[parent].push(child);
  });
  return out;
}

/**
 * Expands a manager's ASSIGNED departments with their sub-queues, ONE LEVEL
 * only: the children of an assigned dept, never the children of those children.
 * Assigned depts keep their order and come first, so `departments[0]` stays the
 * manager's landing dept.
 *
 * This is the first time the Overview parent map affects AUTHORIZATION rather
 * than tile layout (it was Overview-only until now -- INV-38). Two deliberate
 * properties:
 *   - ONE LEVEL. A transitive walk would let a long mis-configured chain
 *     cascade into broad access from a single bad cell.
 *   - FAIL CLOSED. Any error reading the map returns the assigned list
 *     unchanged. Auth must never widen -- or break -- because a config read
 *     failed, so this is wrapped rather than allowed to throw into
 *     `resolveUser_`. A-7 (2026-09-17): the sheet reader does not THROW on a
 *     failed read -- it logs, sets `DEPT_CONFIG_READ_FAILED_` and serves the
 *     seed CONSTANT -- so the try/catch alone never fired and a transient
 *     read error silently expanded from the constant map instead. The flag
 *     is consulted too, so "unreadable" means no expansion either way (the
 *     AUTH_CACHE_TTL_SECONDS window then re-resolves on the next request).
 *
 * Admins and all-departments managers never reach this: they already resolve to
 * `getAllDepartments_()`.
 */
function expandDeptsWithSubQueues_(depts) {
  const assigned = Array.isArray(depts) ? depts.slice() : [];
  if (!assigned.length) return assigned;
  let childMap;
  try {
    childMap = subQueueChildMap_();
  } catch (e) {
    Logger.log('expandDeptsWithSubQueues_: parent map unavailable, no expansion ('
      + (e && e.message ? e.message : e) + ')');
    return assigned;   // fail closed: assigned depts only
  }
  if (deptConfigReadFailed_()) {
    // A-7: the map above came from the seed constant because the Dept Config
    // read ERRORED (not because the sheet is absent). A config typo is the
    // over-grant this guard exists to stop; a config read that failed is not
    // a config, so it confers nothing.
    Logger.log('expandDeptsWithSubQueues_: Dept Config read failed, no expansion (fail closed)');
    return assigned;
  }
  const out = assigned.slice();
  const seen = {};
  assigned.forEach(function (d) { seen[d] = true; });
  assigned.forEach(function (d) {
    (childMap[d] || []).forEach(function (child) {
      if (seen[child]) return;
      seen[child] = true;
      out.push(child);
    });
  });
  return out;
}

/**
 * Effective team-average exclusion list for `dept`: the Active config
 * row's Team Avg Excludes if non-empty, else TEAM_AVG_EXCLUDES[dept],
 * else [].
 */
function getTeamAvgExcludes_(dept) {
  const cfg = getActiveDeptConfigMap_()[dept];
  if (cfg && cfg.teamAvgExcludes.length) return cfg.teamAvgExcludes.slice();
  const c = (typeof TEAM_AVG_EXCLUDES !== 'undefined') && TEAM_AVG_EXCLUDES[dept];
  return Array.isArray(c) ? c.slice() : [];
}

/**
 * Effective queue-extension override list for `dept`: the Active
 * config row's Queue Ext Overrides if non-empty, else
 * DEPT_QUEUE_EXT_OVERRIDES[dept], else [] (caller's data-derived
 * fallback then applies). Consumed by Data.gs::getDeptQueueExts_,
 * which REPLACES its derived ext set when this returns non-empty --
 * so the override semantics match the constant it supersedes.
 */
function getDeptQueueExtsOverride_(dept) {
  const cfg = getActiveDeptConfigMap_()[dept];
  if (cfg && cfg.queueExtOverrides.length) return cfg.queueExtOverrides.slice();
  const c = (typeof DEPT_QUEUE_EXT_OVERRIDES !== 'undefined') && DEPT_QUEUE_EXT_OVERRIDES[dept];
  return Array.isArray(c) ? c.slice() : [];
}

/**
 * Raw inbound-queue aliases for `dept` from the Active config row, else [].
 * Sheet-driven only (no seed constant): these are the raw queue spellings
 * the phone system writes into inbound_calls.entry_queue/final_queue
 * (e.g. "A_Q_CSR") that belong to the dept but differ from its QCD-canonical
 * names. Consumed ONLY by the Inbound report + per-call journey predicates
 * (InboundReport.gs::inboundQueuesForDept_), which UNION these with
 * queuesForDept_(dept) so a call whose entry_queue is a raw alias still
 * attributes to the dept. No QCD / Overview / DQE reader consults this.
 */
/**
 * The RAW CDR "Departments" labels that belong to `dept`.
 *
 * `inbound_calls.final_dept` carries the phone system's ORG-CHART label
 * ("Customer Success", "Inside Sales - Power Mobility", ...), which in this
 * install matches NO dashboard dept header -- so the answered-on-hold carve-out
 * in `inboundDeptPredicate_`, which compared `final_dept` to the dept name, had
 * never once fired (146 such calls in a 2-week window all attributed to nobody).
 * This is the admin-authored bridge between the two name spaces, exactly as
 * `Inbound Queue Aliases` bridges raw vs QCD-canonical QUEUE names.
 *
 * Returns lowercased labels ready for a case-insensitive SQL compare. The dept
 * NAME itself is always included, so an install whose labels DO match keeps
 * working with no config -- this is strictly additive.
 */
function getFinalDeptLabels_(dept) {
  const cfg = getActiveDeptConfigMap_()[dept];
  const out = [];
  const seen = {};
  const add = function (v) {
    const t = String(v == null ? '' : v).trim().toLowerCase();
    if (!t || seen[t]) return;
    seen[t] = true;
    out.push(t);
  };
  add(dept);                                     // the pre-config behavior
  ((cfg && cfg.finalDeptLabels) || []).forEach(add);
  return out;
}

/**
 * The UNION of EVERY dept's Final Dept Labels (each dept's own name included,
 * since `getFinalDeptLabels_` always prepends it), lowercased and deduped.
 *
 * Consumed by `inboundDeptPredicate_` to tell an ATTRIBUTABLE label from an
 * unmapped one. A per-dept list can only answer "is this label MINE?"; it
 * cannot distinguish "this label belongs to another dept" from "this label
 * belongs to no dept at all" -- and only the second case needs a fallback.
 * Without the union, adding one would double-count every call whose label maps
 * to a dept OTHER than the one being queried.
 *
 * Two failure shapes, both safe (DATA-9, broad-scan 2026-10-12 -- this comment
 * used to claim the first returned the empty union):
 *  - A Dept Config read ERROR never reaches the catch below: readDeptConfigRows_
 *    swallows it, serves the constants and raises deptConfigReadFailed_ (so the
 *    payload is not cached). The union is then every roster dept NAME without
 *    the configured labels -- and each dept's own getFinalDeptLabels_ has lost
 *    the same labels, so union and per-dept lists stay CONSISTENT: a label
 *    neither claims falls back to its entry queue, and nothing double-counts.
 *  - A ROSTER read that throws lands in the catch and returns the EMPTY union:
 *    every label looks unmapped and the on-hold arm takes its entry-queue
 *    fallback -- attribution degrades rather than a dept losing calls. That
 *    is single-counted only because the consumers (inboundDeptPredicate_ /
 *    ihRowInDept_) turn their LABEL arm off on an empty union (F61,
 *    broad-scan 2026-10-14): with this dept's full label list still live, the
 *    call matched both its label's dept and its entry queue's.
 * The unsafe shape is a union PARTIAL against FULL per-dept lists, which would
 * double-count; neither path produces it.
 */
function getAllFinalDeptLabels_() {
  const out = [];
  const seen = {};
  const add = function (v) {
    const t = String(v == null ? '' : v).trim().toLowerCase();
    if (!t || seen[t]) return;
    seen[t] = true;
    out.push(t);
  };
  try {
    getAllDepartments_().forEach(add);            // every dept name is a label
    const map = getActiveDeptConfigMap_();
    Object.keys(map).forEach(function (d) {
      add(d);                                     // a config row for a retired dept
      (map[d].finalDeptLabels || []).forEach(add);
    });
  } catch (e) {
    Logger.log('getAllFinalDeptLabels_ failed, treating every label as unmapped: ' + e);
    return [];
  }
  return out;
}

function getInboundQueueAliases_(dept) {
  const cfg = getActiveDeptConfigMap_()[dept];
  const entries = (cfg && cfg.inboundAliases.length) ? cfg.inboundAliases : [];
  // R8-N: entries may be plain raw names (`A_Q_CSR`) or capture-time
  // translation pairs (`A_Q_CSR=A_Q_CustomerSuccess`). Consumers of THIS
  // accessor want the RAW name space (the inboundQueuesForDept_ union that
  // matches pre-normalization rows + DQE sentinels), so return the raw
  // (left) side of a pair; the canonical side is already in
  // queuesForDept_. The pair syntax itself is consumed by cdr-import's
  // icQueueCanonicalMap_ (capture-time entry/final_queue translation).
  const out = [];
  const seen = {};
  entries.forEach(function (e) {
    const t = String(e || '').trim();
    const eq = t.indexOf('=');
    const raw = eq > 0 ? t.slice(0, eq).trim() : t;
    if (raw && !seen[raw]) { seen[raw] = true; out.push(raw); }
  });
  return out;
}

// -- Auto-discovery -------------------------------------------------

/**
 * Scans `QCD Historical Data` (Total Calls rows within the lookback
 * window) and returns queue-name -> { rows, lastSeen }. The set of
 * distinct col-D values is the canonical list of queue names that
 * actually exist in the data -- the source of truth for both the
 * "unmapped queues" surface and save-time queue validation. Empty
 * map on a missing sheet.
 */
function scanQcdQueueNames_() {
  const out = {};
  try {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName('QCD Historical Data');
    if (!sheet) return out;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return out;
    const ssTZ = ss.getSpreadsheetTimeZone();
    const cutoff = new Date(Date.now() - DEPT_CONFIG_QUEUE_LOOKBACK_DAYS * 86400000);
    const cutoffIso = Utilities.formatDate(cutoff, TZ, 'yyyy-MM-dd');
    const values = sheet.getRange(2, 1, lastRow - 1, QCD_HISTORICAL_COLS.VIOLATIONS).getValues();
    for (let i = 0; i < values.length; i++) {
      const r = values[i];
      const source = String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim();
      if (source !== 'Total Calls') continue;
      const queue = String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
      if (!queue) continue;
      const dateIso = rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], ssTZ);
      if (!dateIso || dateIso < cutoffIso) continue;
      let e = out[queue];
      if (!e) { e = { rows: 0, lastSeen: '' }; out[queue] = e; }
      e.rows++;
      if (dateIso > e.lastSeen) e.lastSeen = dateIso;
    }
  } catch (e) {
    // Best-effort.
  }
  return out;
}

/**
 * Builds the discovery list the modal renders: every distinct queue
 * name seen in recent QCD data, annotated with the dept it currently
 * maps to (via the effective queue lists) or null when unmapped.
 * Sorted unmapped-first, then by row count desc.
 */
function discoverQueues_(allDepts) {
  const scanned = scanQcdQueueNames_();
  // queue -> dept it's mapped to (first effective match wins). We use
  // the DIRECT effective list per dept (not queuesForDept_) so a
  // child's queue maps to the child, not also the parent -- the modal
  // reports the most specific owner.
  const queueToDept = {};
  allDepts.forEach(function (d) {
    getDeptQcdQueues_(d).forEach(function (q) {
      if (!queueToDept[q]) queueToDept[q] = d;
    });
  });
  const out = Object.keys(scanned).map(function (q) {
    return {
      queue:    q,
      rows:     scanned[q].rows,
      lastSeen: scanned[q].lastSeen,
      mappedTo: queueToDept[q] || null,
    };
  });
  out.sort(function (a, b) {
    const au = a.mappedTo ? 1 : 0;
    const bu = b.mappedTo ? 1 : 0;
    if (au !== bu) return au - bu;          // unmapped (0) first
    return b.rows - a.rows;                 // then busiest first
  });
  return out;
}

/**
 * S1(c): the inbound-calls name-space discovery for the Dept Config modal.
 * Attributes each raw name via `inboundQueuesForDept_` -- the SAME
 * effective set (canonical queues + Inbound Queue Aliases) the Inbound
 * report's dept scoping uses, so "Attributed to" here is exactly what the
 * report will claim. First-match wins over the dept list (a child queue
 * can therefore show its parent when the parent's rollup includes it --
 * same call the report itself makes). Best-effort: `available:false` when
 * Neon is unreachable so the modal says so instead of hiding the section.
 */
function discoverInboundQueues_(allDepts) {
  let scanned = null;
  try {
    scanned = (typeof scanInboundQueueNames_ === 'function')
      ? scanInboundQueueNames_(DEPT_CONFIG_QUEUE_LOOKBACK_DAYS) : null;
  } catch (e) { scanned = null; }
  if (!scanned) return { available: false, queues: [] };
  const queueToDept = {};
  allDepts.forEach(function (d) {
    const list = (typeof inboundQueuesForDept_ === 'function') ? inboundQueuesForDept_(d) : [];
    list.forEach(function (q) { if (!queueToDept[q]) queueToDept[q] = d; });
  });
  return { available: true, queues: classifyInboundQueues_(scanned, queueToDept) };
}

/**
 * Pure (unit-tested): annotate scanned inbound queue rows with the dept
 * their name attributes to (null = unattributed -> the calls fall out of
 * every dept's Inbound report), sorted unattributed-first then busiest.
 */
function classifyInboundQueues_(scanned, queueToDept) {
  const out = (scanned || []).map(function (s) {
    const name = String(s.queue == null ? '' : s.queue).trim();
    return {
      queue:    name,
      calls:    Number(s.calls) || 0,
      lastSeen: String(s.last_seen || s.lastSeen || ''),
      mappedTo: queueToDept[name] || null,
    };
  }).filter(function (r) { return !!r.queue; });
  out.sort(function (a, b) {
    const au = a.mappedTo ? 1 : 0;
    const bu = b.mappedTo ? 1 : 0;
    if (au !== bu) return au - bu;          // unattributed (0) first
    return b.calls - a.calls;               // then busiest first
  });
  return out;
}

// -- Public RPCs (admin-only) ---------------------------------------

// Batch 1 (item 6): the Dept Config init blob is expensive to build --
// discoverQueues_ scans QCD Historical Data and discoverInboundQueues_ hits
// Neon. Cache it so re-opening the modal is instant; every write path
// (saveDeptConfig / removeDeptConfig) busts it via dcBustCaches_(). Admin-only
// surface, so the shared script cache is safe (no per-viewer personalization).
const DEPT_CONFIG_INIT_CACHE_KEY = 'deptConfig:init:v1';

function getDeptConfigInit() {
  assertAdmin_();
  const cache = CacheService.getScriptCache();
  try {
    const hit = cache.get(DEPT_CONFIG_INIT_CACHE_KEY);
    if (hit) return JSON.parse(hit);
  } catch (e) { /* best-effort: fall through to a fresh build */ }
  const allDepts = getAllDepartments_();
  const cfgMap = getActiveDeptConfigMap_();

  const rosterByDept = {};
  allDepts.forEach(function (d) {
    rosterByDept[d] = getRosterForDepartment_(d).names.slice();
  });

  // Effective (post-merge) view per dept, so the admin sees what is
  // actually in force -- and whether it comes from the sheet or the
  // constant.
  const effective = allDepts.map(function (d) {
    const row = cfgMap[d];
    return {
      dept:              d,
      qcdQueues:         getDeptQcdQueues_(d),
      overviewParent:    getOverviewParentMap_()[d] || '',
      teamAvgExcludes:   getTeamAvgExcludes_(d),
      queueExtOverrides: getDeptQueueExtsOverride_(d),
      inboundAliases:    getInboundQueueAliases_(d),
      finalDeptLabels:   ((getActiveDeptConfigMap_()[d] || {}).finalDeptLabels || []),
      hasRow:            !!row,
    };
  });

  const discovered = discoverQueues_(allDepts);
  let unmappedCount = 0;
  discovered.forEach(function (q) { if (!q.mappedTo) unmappedCount++; });

  // S1(c): the inbound name-space twin of `discovered` (Neon-backed).
  const inboundDiscovery = discoverInboundQueues_(allDepts);

  // DCD-1: the departments "Save all defaults" would write (and the ones it
  // leaves alone because their row was deactivated on purpose).
  let defaultsPlan = { toSave: [], skippedInactive: [] };
  try { defaultsPlan = dcDefaultRowsToSave_(); } catch (eD) { /* the button just stays hidden */ }

  const init = {
    departments:     allDepts,
    rosterByDept:    rosterByDept,
    effective:       effective,
    defaultsToSave:  defaultsPlan.toSave.map(function (r) { return r.dept; }),
    defaultsInactive: defaultsPlan.skippedInactive,
    rows:            readDeptConfigRows_(),
    discoveredQueues: discovered,
    inboundDiscovery: inboundDiscovery,
    unmappedCount:   unmappedCount,
    spreadsheetUrl:  'https://docs.google.com/spreadsheets/d/' + getSpreadsheetId_() + '/edit',
  };
  // A-2 (the R8-C4 discipline, applied to this endpoint's OWN cache): don't
  // pin a degraded picture of the config for the 6 h TTL. Two degraded
  // shapes: (a) the config read errored this execution -- `rows` is [] and
  // `effective` is constants-only, which an admin would read as "nothing is
  // configured" and might then "correct"; (b) the inbound discovery came
  // back unavailable while Neon IS configured -- a transient blip, not the
  // stable unconfigured state (which is fine to cache: it can't heal within
  // a TTL without an operator adding properties anyway).
  const cfgDegraded = (typeof deptConfigReadFailed_ === 'function') && deptConfigReadFailed_();
  const neonConfigured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST');
  const discoveryBlip = neonConfigured && inboundDiscovery && inboundDiscovery.available === false;
  if (cfgDegraded || discoveryBlip) {
    Logger.log('getDeptConfigInit: skipping cache put (%s) -- degraded init must not pin.',
      cfgDegraded ? 'Dept Config read errored' : 'inbound discovery unavailable with Neon configured');
    return init;
  }
  try { cache.put(DEPT_CONFIG_INIT_CACHE_KEY, JSON.stringify(init), REPORT_CACHE_TTL_SECONDS); }
  catch (e) { /* best-effort */ }
  return init;
}

/**
 * Validates + upserts a single dept's config row. Validation is the
 * point of this engine -- it catches the silent-failure footguns that
 * the raw-constant edit path had no guard for:
 *   - Department must be a real DO NOT EDIT! header.
 *   - Every QCD queue token must be a queue name actually seen in
 *     QCD Historical Data (or already in the dept's constant) --
 *     blocks the typo'd-queue -> empty-modal footgun.
 *   - Overview Parent (if set) must be a real dept, differ from the
 *     dept, and not create a parent cycle.
 *   - Every Team Avg Exclude must be on the dept's roster.
 */
function saveDeptConfig(req) {
  assertAdmin_();
  return saveDeptConfigRow_(req, false);
}

/**
 * saveDeptConfig's body -- every validation, the lock, the write, the cache
 * bust -- shared with saveDeptConfigDefaults so the bulk save can never accept
 * a row the single save would refuse. `deferPublish` skips the H2 standards
 * republish so a bulk run publishes ONCE at the end. Trailing underscore:
 * RPC-unreachable; both public callers assert admin first.
 */
function saveDeptConfigRow_(req, deferPublish) {
  const dept = String((req && req.dept) || '').trim();
  if (!dept) throw new Error('Department is required.');

  const allDepts = getAllDepartments_();
  if (allDepts.indexOf(dept) === -1) {
    throw new Error('"' + dept + '" is not a department. It must match a '
      + 'column header in the DO NOT EDIT! roster sheet exactly.');
  }

  const qcdQueues         = dcNormalizeList_(req && req.qcdQueues, 'QCD Queues');
  const overviewParent    = String((req && req.overviewParent) || '').trim();
  const teamAvgExcludes   = dcNormalizeList_(req && req.teamAvgExcludes, 'Team Avg Excludes');
  const queueExtOverrides = dcNormalizeList_(req && req.queueExtOverrides, 'Queue Ext Overrides');
  const inboundAliases    = dcNormalizeList_(req && req.inboundAliases, 'Inbound Queue Aliases');
  const finalDeptLabels   = dcNormalizeList_(req && req.finalDeptLabels, 'Final Dept Labels');
  const active            = !(req && req.active === false);   // default TRUE
  const notes             = String((req && req.notes) || '').trim().slice(0, 500);

  // --- QCD queue validation: every token must exist in the data
  // (or already be in this dept's constant, so a seeded queue with no
  // recent rows stays valid). ---
  let queueValidationSkipped = '';   // F11: set when there was nothing to validate against
  if (qcdQueues.length) {
    const known = scanQcdQueueNames_();
    const constSet = {};
    const constArr = (typeof DEPT_QCD_QUEUES !== 'undefined') && DEPT_QCD_QUEUES[dept];
    if (Array.isArray(constArr)) constArr.forEach(function (q) { constSet[q] = true; });
    // CORE-6: the dept's OWN effective queues (incl. previously-SAVED sheet
    // rows) stay valid even after going quiet past the 180-day scan window
    // -- otherwise a sheet-added queue with no constant entry made the row
    // un-editable: any Save of that dept (even to change Notes) re-validated
    // the whole list and rejected the stale-but-legitimate queue.
    getDeptQcdQueues_(dept).forEach(function (q) { constSet[q] = true; });
    // F11: an EMPTY discovery universe means we could not read the queue
    // names at all -- a missing/emptied/trimmed QCD Historical Data sheet, or
    // a fresh install before first ingest. There is nothing to validate
    // AGAINST, so rejecting is not "strict", it is wrong: every queue name
    // looks unknown and the admin cannot save a correct config. (This matters
    // because scanQcdQueueNames_ reads the SHEET directly and has no Neon
    // path, so it goes blind the day QCD_READ_SOURCE=neon and the sheet is
    // retired -- the B-2 class, in the QCD dimension.) Fail OPEN with a
    // non-blocking warning; a NON-empty universe still rejects genuine typos,
    // which is the case this check exists for.
    const knownNames = Object.keys(known);
    const unknown = knownNames.length
      ? qcdQueues.filter(function (q) { return !known[q] && !constSet[q]; })
      : [];
    if (!knownNames.length) {
      queueValidationSkipped = 'Could not read any queue names from QCD Historical Data, '
        + 'so the queue list was saved WITHOUT validation. If the sheet is present and '
        + 'populated this is a real problem worth checking (Operator State #14); on a '
        + 'fresh install it just means the first ingest has not run yet.';
    }
    if (unknown.length) {
      const sample = Object.keys(known).sort().slice(0, 25);
      throw new Error('Unknown QCD queue name(s): ' + unknown.join(', ')
        + '. Queue names must match QCD Historical Data column D exactly. '
        + (sample.length
            ? 'Queues seen in the last ' + DEPT_CONFIG_QUEUE_LOOKBACK_DAYS
              + ' days: ' + sample.join(', ') + '.'
            : 'No QCD queues found in recent data.'));
    }
  }

  // --- M2 hardening: NON-BLOCKING warning when a saved queue is also
  // mapped to another dept. Double-mapping is tolerated downstream (the
  // Overview attributes a shared queue to EVERY dept that lists it --
  // companyOverview v28 M2), so this is a heads-up, not a rejection: it's
  // almost always a config slip that would silently inflate two depts'
  // QCD numbers from the same queue. Computed against the OTHER depts'
  // current effective lists (this dept's new row isn't written yet). ---
  const queueWarnings = [];
  if (queueValidationSkipped) queueWarnings.push(queueValidationSkipped);   // F11
  if (qcdQueues.length) {
    const otherDepts = allDepts.filter(function (d) { return d !== dept; });
    qcdQueues.forEach(function (q) {
      const owners = otherDepts.filter(function (d) {
        return getDeptQcdQueues_(d).indexOf(q) !== -1;
      });
      if (owners.length) {
        queueWarnings.push('Queue "' + q + '" is also mapped to: '
          + owners.join(', ') + '.');
      }
    });
  }

  // --- Overview Parent validation. ---
  if (overviewParent) {
    if (overviewParent === dept) {
      throw new Error('A department cannot be its own Overview parent.');
    }
    if (allDepts.indexOf(overviewParent) === -1) {
      throw new Error('Overview parent "' + overviewParent + '" is not a '
        + 'department. It must match a DO NOT EDIT! column header exactly.');
    }
    if (dcWouldCreateParentCycle_(dept, overviewParent)) {
      throw new Error('Setting "' + overviewParent + '" as the parent of "'
        + dept + '" would create a nesting cycle.');
    }
  }

  // --- Team Avg Excludes validation: each must be on the dept roster. ---
  if (teamAvgExcludes.length) {
    const roster = {};
    getRosterForDepartment_(dept).names.forEach(function (n) { roster[n] = true; });
    const offRoster = teamAvgExcludes.filter(function (n) { return !roster[n]; });
    if (offRoster.length) {
      throw new Error('Team-avg-exclude name(s) not on the ' + dept
        + ' roster: ' + offRoster.join(', ')
        + '. Names must match a DO NOT EDIT! roster entry exactly.');
    }
  }

  // --- Queue Ext Overrides validation: digit-only tokens (queue
  // extensions are numeric, per parseExtensions_ in Data.gs). ---
  if (queueExtOverrides.length) {
    const nonNumeric = queueExtOverrides.filter(function (x) { return !/^\d+$/.test(x); });
    if (nonNumeric.length) {
      throw new Error('Queue ext override(s) must be digits only: '
        + nonNumeric.join(', ') + '. These are numeric queue extensions '
        + '(e.g. 103, 108), not queue names.');
    }
  }

  // --- Inbound Queue Aliases validation: these are raw queue NAMES (not
  // extensions), so a digit-only token is almost certainly a mistaken ext
  // entry. We can't validate the names against a known list (they live only
  // in inbound_calls / Raw Data, not on the dashboard), so this is the one
  // hard guard; the rest is normalized (trim/dedupe/length-cap). ---
  if (inboundAliases.length) {
    // R8-N: an entry may be `raw` (attribution-only alias, as before) or
    // `raw=canonical` (alias + capture-time translation -- cdr-import's
    // icQueueCanonicalMap_ reads the pair). Validate both shapes.
    const rawSides = [];
    const badPairs = [];
    const badCanonical = [];
    // The canonical targets a pair may name: the row's own QCD Queues field
    // (being saved now), falling back to the dept's current effective list.
    const allowedCanonical = {};
    (qcdQueues.length ? qcdQueues
      : (typeof queuesForDept_ === 'function' ? (queuesForDept_(dept) || []) : []))
      .forEach(function (q) { allowedCanonical[String(q).trim().toLowerCase()] = true; });
    inboundAliases.forEach(function (t) {
      const s = String(t || '').trim();
      const eq = s.indexOf('=');
      if (eq === -1) { rawSides.push(s); return; }
      const raw = s.slice(0, eq).trim();
      const canonical = s.slice(eq + 1).trim();
      if (!raw || !canonical || canonical.indexOf('=') !== -1) { badPairs.push(s); return; }
      rawSides.push(raw);
      if (!allowedCanonical[canonical.toLowerCase()]) badCanonical.push(s);
    });
    if (badPairs.length) {
      throw new Error('Malformed inbound alias pair(s): ' + badPairs.join(', ')
        + '. Use `RawName` or `RawName=CanonicalQcdQueue` (one `=`).');
    }
    if (badCanonical.length) {
      throw new Error('Inbound alias pair(s) name a canonical queue that is not one of '
        + dept + '\'s QCD queues: ' + badCanonical.join(', ')
        + '. The `=` right side must match a queue in the QCD Queues field '
        + '(capture-time translation writes it into inbound_calls.entry_queue).');
    }
    const digitOnly = rawSides.filter(function (x) { return /^\d+$/.test(x); });
    if (digitOnly.length) {
      throw new Error('Inbound queue alias(es) look like extensions: '
        + digitOnly.join(', ') + '. Enter the raw QUEUE NAMES the phone '
        + 'system emits (e.g. A_Q_CSR, Backup CSR), not numeric extensions.');
    }
  }

  // --- Final Dept Labels validation: these are the RAW CDR "Departments"
  // org-chart strings (e.g. "Customer Success", "Patient Intake - Supplies"),
  // matched case-insensitively against inbound_calls.final_dept. They cannot be
  // validated against a known list (they live only in the CDR feed), so the
  // guards are: no digit-only tokens (that would be an extension), and no label
  // claimed by ANOTHER dept -- a label mapped twice would attribute one
  // answered-on-hold call to two departments, breaking the one-call-one-dept
  // contract the entry-queue arm already honors. ---
  if (finalDeptLabels.length) {
    const digitOnly = finalDeptLabels.filter(function (x) { return /^\d+$/.test(String(x)); });
    if (digitOnly.length) {
      throw new Error('Final dept label(s) look like extensions: ' + digitOnly.join(', ')
        + '. Enter the raw CDR "Departments" text (e.g. Customer Success), '
        + 'not numeric extensions.');
    }
    const claimed = {};
    const cfgMap = getActiveDeptConfigMap_();
    Object.keys(cfgMap).forEach(function (d) {
      if (d === dept) return;   // this row is being replaced
      (cfgMap[d].finalDeptLabels || []).forEach(function (l) {
        claimed[String(l).trim().toLowerCase()] = d;
      });
    });
    const dupes = [];
    finalDeptLabels.forEach(function (l) {
      const owner = claimed[String(l).trim().toLowerCase()];
      if (owner) dupes.push(l + ' (already mapped to ' + owner + ')');
    });
    if (dupes.length) {
      throw new Error('Final dept label(s) already claimed by another department: '
        + dupes.join('; ') + '. One label maps to exactly one dept -- remove it '
        + 'there first if it belongs here.');
    }
  }

  const admin = Session.getActiveUser().getEmail();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  try {
    const mirrorWarning = upsertDeptConfigRow_({
      dept:              dept,
      qcdQueues:         qcdQueues,
      overviewParent:    overviewParent,
      teamAvgExcludes:   teamAvgExcludes,
      queueExtOverrides: queueExtOverrides,
      inboundAliases:    inboundAliases,
      finalDeptLabels:   finalDeptLabels,
      active:            active,
      notes:             notes,
      admin:             admin,
    });
    if (mirrorWarning) queueWarnings.push(mirrorWarning);   // S2B-5
    dcBustCaches_();
    // H2: Team Avg Excludes is one of the published standards -- republish
    // (best-effort; the Health row reports a failure, the save stands). The
    // typeof guard is for suites that load DeptConfig.gs without Util.gs.
    if (!deferPublish && typeof publishDashboardStandards_ === 'function') publishDashboardStandards_();
  } finally {
    lock.releaseLock();
  }
  return { saved: true, warnings: queueWarnings };
}

/**
 * DCD-1 (owner 2026-11-09): which departments "Save all defaults" would write.
 * A department qualifies when it has NO row at all in the active config
 * source -- active or not -- and at least one non-empty built-in default
 * (QCD queues, Overview parent, team-avg excludes, queue-ext overrides). A
 * department with an INACTIVE row was reverted to the defaults on purpose
 * (removeDeptConfig), so it is reported and left alone; one with nothing
 * built in has nothing to save. The values are the EFFECTIVE ones the
 * dashboard already uses, so saving them moves no figure.
 */
function dcDefaultRowsToSave_() {
  const rows = readDeptConfigRows_();
  const anyRow = {}, inactive = {};
  rows.forEach(function (r) {
    if (!r || !r.dept) return;
    anyRow[r.dept] = true;
    if (!r.active) inactive[r.dept] = true;
  });
  const parentMap = getOverviewParentMap_();
  const toSave = [], skippedInactive = [];
  getAllDepartments_().forEach(function (d) {
    if (anyRow[d]) {
      if (inactive[d] && !getActiveDeptConfigMap_()[d]) skippedInactive.push(d);
      return;
    }
    const rec = {
      dept:              d,
      qcdQueues:         getDeptQcdQueues_(d).slice(),
      overviewParent:    parentMap[d] || '',
      teamAvgExcludes:   getTeamAvgExcludes_(d).slice(),
      queueExtOverrides: getDeptQueueExtsOverride_(d).slice(),
    };
    if (rec.qcdQueues.length || rec.overviewParent || rec.teamAvgExcludes.length || rec.queueExtOverrides.length) {
      toSave.push(rec);
    }
  });
  return { toSave: toSave, skippedInactive: skippedInactive };
}

/**
 * DCD-1: "Save all defaults as sheet rows" -- one click instead of an Edit +
 * Save per department. The CDR Import pipeline reads only saved Dept Config
 * rows (icDeptConfigActiveRows_), so a department running on the dashboard's
 * built-in defaults is invisible to its call capture and diagnostics (CLN-6).
 * INV-01 carve-out (DeptConfig.gs): admin gate here, then each row goes
 * through saveDeptConfigRow_ -- the single save's validation, script lock,
 * Updated By/At stamp and cache bust -- with the standards republished once.
 * A row the validation refuses is reported, never forced; the rest still save.
 * Returns { saved: [dept], failed: [{dept, error}], skippedInactive: [dept],
 * warnings: [string] }.
 */
function saveDeptConfigDefaults() {
  assertAdmin_();
  const plan = dcDefaultRowsToSave_();
  const out = { saved: [], failed: [], skippedInactive: plan.skippedInactive, warnings: [] };
  plan.toSave.forEach(function (rec) {
    try {
      const res = saveDeptConfigRow_({
        dept: rec.dept,
        qcdQueues: rec.qcdQueues,
        overviewParent: rec.overviewParent,
        teamAvgExcludes: rec.teamAvgExcludes,
        queueExtOverrides: rec.queueExtOverrides,
        inboundAliases: [],
        finalDeptLabels: [],
        active: true,
        notes: 'Saved from the built-in default (Save all defaults)',
      }, true);
      out.saved.push(rec.dept);
      ((res && res.warnings) || []).forEach(function (w) { out.warnings.push(rec.dept + ': ' + w); });
    } catch (e) {
      out.failed.push({ dept: rec.dept, error: (e && e.message) ? e.message : String(e) });
    }
  });
  if (out.saved.length && typeof publishDashboardStandards_ === 'function') publishDashboardStandards_();
  try {
    Logger.log('[dept-config] Save all defaults by ' + Session.getActiveUser().getEmail() + ': saved '
      + (out.saved.join(', ') || 'none') + (out.failed.length ? '; refused ' + out.failed.map(function (f) { return f.dept; }).join(', ') : '')
      + (out.skippedInactive.length ? '; left inactive ' + out.skippedInactive.join(', ') : ''));
  } catch (eL) { /* audit line is best-effort */ }
  return out;
}

/**
 * Soft-removes a dept's config row (Active=FALSE), reverting the dept
 * to pure constant behavior. Hard deletion is intentionally not
 * exposed via RPC -- edit the sheet directly. Returns the count of
 * rows deactivated.
 */
function removeDeptConfig(req) {
  assertAdmin_();
  const dept = String((req && req.dept) || '').trim();
  if (!dept) throw new Error('Department is required.');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  let removed = 0;
  const warnings = [];
  try {
    const res = deactivateDeptConfig_(dept);
    removed = res.count;
    if (res.warning) warnings.push(res.warning);   // S2B-5
    dcBustCaches_();
    if (typeof publishDashboardStandards_ === 'function') publishDashboardStandards_();   // H2 -- see saveDeptConfig
  } finally {
    lock.releaseLock();
  }
  return { removed: removed, warnings: warnings };
}

// -- Write helpers (trailing underscore; RPC-unreachable) ----------
// Writes go to the ACTIVE source (Neon when CONFIG_SOURCE=neon, else the
// sheet). Both clear the per-execution memo so the next accessor re-reads.
//
// S2B-5 (broad-scan 2026-09-23, Batch 11): under CONFIG_SOURCE=neon the SHEET
// is still read -- by the OTHER projects, which have no Neon config reader:
// cdr-import's capture-time queue recognition + canonical translation
// (inboundCalls.js, INV-54's third consumer) and cdr-report's
// queueOverlapAudit.js -- and by this project as the outage fallback. A
// Neon-only write left all of them on the pre-flip copy, so a new Inbound
// queue alias reached the dashboard and never reached capture (the Operator
// State #38 blindness), with no warning. So a Neon write is MIRRORED to the
// sheet: Neon stays authoritative (it is written first and a failure there
// still throws), the mirror is best-effort, and a failed mirror comes back as
// a WARNING string the caller surfaces -- never as a failed save.

function upsertDeptConfigRow_(rec) {
  if (getConfigSource_() === 'neon') {
    neonUpsertDeptConfigRow_(rec);
    return dcMirrorToSheet_(function () { sheetUpsertDeptConfigRow_(rec); }, rec.dept);
  }
  sheetUpsertDeptConfigRow_(rec);
  return null;
}

/** S2B-5: run a sheet mirror write; null on success, a warning string on failure. */
function dcMirrorToSheet_(fn, dept) {
  try {
    fn();
    return null;
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    Logger.log('Dept Config (CONFIG_SOURCE=neon): saved to Neon, but the SHEET mirror for '
      + dept + ' failed: ' + msg);
    return 'Saved to Neon, but the Dept Config SHEET copy was not updated (' + msg + '). '
      + 'cdr-import\'s call capture reads only the sheet -- re-save this dept, or copy the row '
      + 'to the sheet by hand (Operator State #25).';
  } finally {
    DEPT_CONFIG_ROWS_MEMO_ = null;
  }
}

function sheetUpsertDeptConfigRow_(rec) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.DEPT_CONFIG);
  if (!sheet) throw new Error('Dept Config sheet missing -- run setup().');
  const lastRow = sheet.getLastRow();
  const now = new Date();

  let existingRow = -1;
  if (lastRow >= 2) {
    const col = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < col.length; i++) {
      if (String(col[i][0] || '').trim() === rec.dept) { existingRow = i + 2; break; }
    }
  }
  // CORE-7: notes are admin free text and inbound aliases are raw
  // phone-system queue names that can't be list-validated -- neutralize
  // formula-leading values (dcParseList_/readers see the original string;
  // the leading apostrophe is Sheets formatting, not content). S2B-7: so are
  // the team-avg excludes -- validated to ROSTER names, but a roster name is
  // a feed spelling and can lead with a formula character. So are the QCD
  // queues (Batch 5 follow-on): validated against QCD col D, which is itself
  // written from the feed. The other fields are validated to real depts /
  // digits upstream.
  const rowValues = [
    rec.dept,
    sheetSafeCell_(rec.qcdQueues.join(', ')),
    rec.overviewParent || '',
    sheetSafeCell_(rec.teamAvgExcludes.join(', ')),   // S2B-7: roster names from the feed can lead with =/+/-/@
    rec.queueExtOverrides.join(', '),
    rec.active ? 'TRUE' : 'FALSE',
    rec.admin || '',
    now,
    sheetSafeCell_(rec.notes || ''),
    sheetSafeCell_((rec.inboundAliases || []).join(', ')),   // col 10 (appended)
    sheetSafeCell_((rec.finalDeptLabels || []).join(', ')),  // col 11 (appended)
  ];
  if (existingRow > 0) {
    sheet.getRange(existingRow, 1, 1, rowValues.length).setValues([rowValues]);
  } else {
    sheet.appendRow(rowValues);
  }
  DEPT_CONFIG_ROWS_MEMO_ = null;   // force fresh read next accessor call
}

/** Neon upsert (department PK). List cols stored as the same comma-joined
 *  text the sheet uses, so the reader's dcParseList_ yields identical lists. */
function neonUpsertDeptConfigRow_(rec) {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) throw new Error('Neon unreachable -- dept_config write skipped (CONFIG_SOURCE=neon).');
  try {
    ensureDeptConfigTable_(conn);
    const sql = 'INSERT INTO dept_config (department, qcd_queues, overview_parent, '
      + 'team_avg_excludes, queue_ext_overrides, active, updated_by, updated_at, notes, inbound_aliases, '
      + 'final_dept_labels) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, now(), ?, ?, ?) '
      + 'ON CONFLICT (department) DO UPDATE SET qcd_queues=EXCLUDED.qcd_queues, '
      + 'overview_parent=EXCLUDED.overview_parent, team_avg_excludes=EXCLUDED.team_avg_excludes, '
      + 'queue_ext_overrides=EXCLUDED.queue_ext_overrides, active=EXCLUDED.active, '
      + 'updated_by=EXCLUDED.updated_by, updated_at=now(), notes=EXCLUDED.notes, '
      + 'inbound_aliases=EXCLUDED.inbound_aliases, '
      + 'final_dept_labels=EXCLUDED.final_dept_labels';
    const st = conn.prepareStatement(sql);
    st.setString(1, rec.dept);
    st.setString(2, rec.qcdQueues.join(', '));
    st.setString(3, rec.overviewParent || '');
    st.setString(4, rec.teamAvgExcludes.join(', '));
    st.setString(5, rec.queueExtOverrides.join(', '));
    st.setBoolean(6, !!rec.active);
    st.setString(7, rec.admin || '');
    st.setString(8, rec.notes || '');
    st.setString(9, (rec.inboundAliases || []).join(', '));
    st.setString(10, (rec.finalDeptLabels || []).join(', '));
    st.executeUpdate();
    st.close();
  } finally {
    try { conn.close(); } catch (e) {}
  }
  DEPT_CONFIG_ROWS_MEMO_ = null;
}

// Returns { count, warning } -- warning is the S2B-5 sheet-mirror failure, or null.
function deactivateDeptConfig_(dept) {
  if (getConfigSource_() === 'neon') {
    const count = neonDeactivateDeptConfig_(dept);
    const warning = dcMirrorToSheet_(function () { sheetDeactivateDeptConfig_(dept); }, dept);
    return { count: count, warning: warning };
  }
  return { count: sheetDeactivateDeptConfig_(dept), warning: null };
}

function sheetDeactivateDeptConfig_(dept) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.DEPT_CONFIG);
  if (!sheet) return 0;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  const range = sheet.getRange(2, 1, lastRow - 1, DEPT_CONFIG_HEADERS.length);
  const values = range.getValues();
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0] || '').trim() === dept && dcIsActive_(values[i][5])) {
      // R8-3 (CORE-7 completion): write ONLY the Active cell (col 6). The old
      // whole-block round-trip re-armed neutralized formula cells (the
      // leading apostrophe is formatting -- getValues returns the bare
      // "=..." string, setValues makes it a live formula) across the
      // ENTIRE block: notes, inbound aliases, any admin free text.
      sheet.getRange(2 + i, 6).setValue('FALSE');
      count++;
    }
  }
  DEPT_CONFIG_ROWS_MEMO_ = null;
  return count;
}

function neonDeactivateDeptConfig_(dept) {
  const conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) throw new Error('Neon unreachable -- dept_config deactivate skipped (CONFIG_SOURCE=neon).');
  let count = 0;
  try {
    ensureDeptConfigTable_(conn);
    const st = conn.prepareStatement('UPDATE dept_config SET active=false, updated_at=now() '
      + 'WHERE department=? AND active=true');
    st.setString(1, dept);
    count = st.executeUpdate() || 0;
    st.close();
  } finally {
    try { conn.close(); } catch (e) {}
  }
  DEPT_CONFIG_ROWS_MEMO_ = null;
  return count;
}

/**
 * EDITOR-RUN (admin) migration helpers for C2.
 *   backfillDeptConfigToNeon()  -- copy every sheet row into dept_config
 *     (idempotent upsert). Run BEFORE flipping CONFIG_SOURCE=neon.
 *   compareDeptConfigSources()  -- parity gate: report depts present in one
 *     source but not the other, and any field that differs. Run after the
 *     backfill; flip the flag only when it's clean.
 */
function backfillDeptConfigToNeon() {
  assertAdmin_();
  const rows = sheetReadDeptConfigRows_();
  let n = 0;
  rows.forEach(function (r) {
    neonUpsertDeptConfigRow_({
      dept: r.dept, qcdQueues: r.qcdQueues, overviewParent: r.overviewParent,
      teamAvgExcludes: r.teamAvgExcludes, queueExtOverrides: r.queueExtOverrides,
      active: r.active, admin: r.updatedBy || Session.getActiveUser().getEmail(),
      notes: r.notes, inboundAliases: r.inboundAliases,
      finalDeptLabels: r.finalDeptLabels,
    });
    n++;
  });
  Logger.log('backfillDeptConfigToNeon: upserted %s row(s) into dept_config.', n);
  return { upserted: n };
}

function compareDeptConfigSources() {
  assertAdmin_();
  const sheet = sheetReadDeptConfigRows_();
  // CORE-5: neonReadDeptConfigRows_ returns null on unreachable/error. The
  // old `|| []` coercion compared the sheet against an empty phantom table
  // -- and with an EMPTY sheet (fresh install) printed a false "PARITY
  // CLEAN" without Neon ever having been read, green-lighting a
  // CONFIG_SOURCE flip against nothing. Mirror the Alert/Digest compare
  // gates (F-5): unreachable => clean:false + error, nothing compared.
  const neon = neonReadDeptConfigRows_();
  if (neon === null) {
    Logger.log('compareDeptConfigSources: NEON UNREACHABLE -- no comparison performed. '
      + 'Do NOT flip CONFIG_SOURCE on this result.');
    return { clean: false, compared: 0, error: 'Neon unreachable -- no comparison performed.',
             missingInNeon: [], missingInSheet: [], mismatched: [], duplicates: [] };
  }
  const key = function (r) {
    return JSON.stringify([r.qcdQueues, r.overviewParent, r.teamAvgExcludes,
      r.queueExtOverrides, r.active, r.notes, r.inboundAliases,
      r.finalDeptLabels]);
  };
  // F42: duplicates fail the gate; the verdict counts what it compared.
  const entries = function (rows) { return rows.map(function (r) { return [r.dept, key(r)]; }); };
  return configSourceCompare_('compareDeptConfigSources', entries(sheet), entries(neon));
}

/**
 * Busts the single fixed-key Overview cache so a config change shows
 * up on the landing page immediately (matches OrphanFix.gs). The
 * per-(dept, range) QCD / report caches are left to TTL out
 * (REPORT_CACHE_TTL_SECONDS, 6h since R24) -- enumerating their
 * compound keys isn't practical.
 */
function dcBustCaches_() {
  try { CacheService.getScriptCache().remove(overviewCacheKey_()); }
  catch (e) { /* best-effort */ }
  // Item 6: bust the cached Dept Config init blob so a save/remove shows up
  // on the next cold modal open.
  try { CacheService.getScriptCache().remove(DEPT_CONFIG_INIT_CACHE_KEY); }
  catch (e) { /* best-effort */ }
}

// -- Validators / parsers ------------------------------------------

/**
 * Walks the merged parent map (with the proposed dept->parent edge
 * added) from `parent` upward and returns true if it reaches `dept`
 * -- i.e. the edit would create a cycle. Uses a visited-set so it
 * terminates even if the map already contains a cycle that does NOT
 * close back on `dept` (the old fixed 50-hop cap would spin to the cap
 * and wrongly return false in that case); any loop encountered is
 * treated as cyclic and rejected.
 */
function dcWouldCreateParentCycle_(dept, parent) {
  const map = getOverviewParentMap_();
  map[dept] = parent;
  let cur = parent;
  const seen = {};
  while (cur) {
    if (cur === dept) return true;   // proposed edge closes a cycle on dept
    if (seen[cur]) return true;      // hit a pre-existing loop -> reject as cyclic
    seen[cur] = true;
    cur = map[cur];
  }
  return false;
}

/** Splits a comma-separated cell into a trimmed, de-duped, order-preserving list. */
function dcParseList_(raw) {
  const s = String(raw == null ? '' : raw);
  const seen = {};
  const out = [];
  s.split(',').forEach(function (tok) {
    const t = tok.trim();
    if (t && !seen[t]) { seen[t] = true; out.push(t); }
  });
  return out;
}

/**
 * Normalizes a list input that may arrive as an array (from the
 * client) or a comma-separated string. Trims, de-dupes, length-caps,
 * and rejects oversized input. Returns a clean string[].
 */
function dcNormalizeList_(raw, label) {
  let list;
  if (Array.isArray(raw)) {
    const seen = {};
    list = [];
    raw.forEach(function (tok) {
      const t = String(tok == null ? '' : tok).trim();
      if (t && !seen[t]) { seen[t] = true; list.push(t); }
    });
  } else {
    list = dcParseList_(raw);
  }
  const joined = list.join(', ');
  if (joined.length > DEPT_CONFIG_MAX_FIELD_LENGTH) {
    throw new Error((label || 'Field') + ' is too long.');
  }
  return list;
}

/** TRUE unless the cell is an explicit falsey marker (mirrors readAgentAliases_). */
function dcIsActive_(raw) {
  return !(raw === false || raw === 'FALSE' || raw === 'false'
        || raw === 0 || raw === 'no' || raw === 'No');
}
