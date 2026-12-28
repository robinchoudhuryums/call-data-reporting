/**
 * Orphan Fix engine -- the dashboard's ORIGINAL public write path.
 *
 * Background. The pipeline (`buildDQEHistoricalData`) canonicalizes
 * raw CDR agent names against the roster (INV-24) using a
 * paren-stripping heuristic. Names that don't paren-match (typos,
 * marriages, hyphenations, exotic spellings) land in DQE Historical
 * Data under the orphan form -- they're real activity but they
 * don't show up under any roster.
 *
 * Before this engine: an admin had to either edit the roster cell
 * to add the orphan as an alias, or wait for the orphan to recur
 * and manually rename rows by hand in the spreadsheet. Neither
 * scales.
 *
 * After: admins open the Orphan Fix modal (Admin menu), see the
 * list of orphans across all depts, pick a canonical roster name
 * for each, and optionally backfill the rename across past data.
 *
 * SECURITY MODEL -- read carefully before editing.
 *
 * This file holds the FIRST public functions in the dashboard that
 * write to a sheet (INV-01 now carries the AUTHORITATIVE carve-out
 * list -- the Access Control / Dept Config / Alert+Digest config
 * editors and the Coaching close joined later; everywhere else stays
 * read-only). Two reasons we accepted the exception here:
 *   (a) The action is genuinely useful and infrequent; there's no
 *       sensible read-only alternative.
 *   (b) The blast radius is bounded: alias adds touch ONE row in
 *       Agent Alias Overrides; backfill renames touch exactly the
 *       Agent Name column of DQE Historical Data for rows where
 *       Agent Name === fromName.
 *
 * Mitigations (all four must stay in place):
 *   1. Every public callable starts with `assertAdmin_()` -- the
 *      same check Alerts.gs and Digest.gs use. Non-admin RPCs are
 *      rejected before any input is touched.
 *   2. Inputs are validated to reject queue-sentinel names
 *      (`A_Q_*`, `Backup CSR`), empty strings, oversized strings,
 *      and self-renames. `toName` for a rename MUST be on at
 *      least one dept's roster -- you can't rename to a brand-new
 *      name without first adding it to the roster.
 *   3. `LockService.getScriptLock()` serializes writes so a daily
 *      build + concurrent admin rename can't race on the Agent
 *      column.
 *   4. Every write -- alias add OR backfill rename -- appends a
 *      row to `Orphan Fix Log` BEFORE returning to the client.
 *      The log is append-only and idempotently created by setup().
 *
 * The downstream cache layers (companyOverview:v32, summary:v29,
 * individual:v16, etc.; see INV-30 for the canonical list) will
 * hold stale data for up to 6 hours (REPORT_CACHE_TTL_SECONDS,
 * R24) after a rename -- though the morning ingest's freshness tag
 * usually mints new keys sooner. We invalidate the single fixed-key
 * `companyOverview:` entry on every successful write; the
 * per-(dept, range) caches are left to TTL out naturally.
 *
 * Public entries (all admin-only, all callable via
 * google.script.run):
 *   getOrphanFixInit() ->
 *     { orphans: [{ name, rows, lastSeen, sampleExts }],
 *       rosterNames: [...],   // sorted union across all depts
 *       aliases:     [...],   // current Agent Alias Overrides rows
 *       log:         [...],   // last 20 Orphan Fix Log rows
 *       sisterHidden: { count, queues: [{ ext, label }] },   // OF-1
 *       spreadsheetUrl: string }
 *   addAgentAlias({ oldName, canonicalName, notes? }) -> { added: 1 }
 *   removeAgentAlias({ oldName }) -> { removed: N }
 *   applyOrphanRename({ fromName, toName, alsoAddAlias?, notes? })
 *     -> { renamed: N, aliasAdded: boolean }
 *   addOrphanToRoster({ name, department, extensions, notes? })
 *     -> { added: 1, cell: 'A1-notation' }
 *     The "orphan is actually a NEW EMPLOYEE" flow: appends one
 *     "Name, ext1, ext2" cell to the bottom of the chosen dept's
 *     DO NOT EDIT! column. Extensions are REQUIRED (operator
 *     decision) -- the roster cell format embeds them (INV-03) and
 *     queue matching depends on them. The column is located by the
 *     same first-blank-terminated header scan getAllDepartments_
 *     uses, so the write is structurally confined to the dept block
 *     (the insurance block in cols X-AG sits past the blank column
 *     and is unreachable). The new entry takes effect everywhere on
 *     the next cache TTL, and the pipeline canonicalizes incoming
 *     CDR names against it from the next build (INV-24) -- which is
 *     why the name pre-fills byte-exact from the orphan.
 */

const ORPHAN_FIX_MAX_NAME_LENGTH = 200;

// Batch 1 (item 6): the Outlier Fix modal's init blob is expensive to build
// -- computeOrphans_ scans up to ORPHAN_LOOKBACK_DAYS of DQE Historical Data.
// Cache the whole blob so re-opening the modal is instant. Every write path
// busts it via bustOrphanFixCache_() (and the client updates in place per
// item 5a, so the bust only matters for the NEXT cold open). Admin-only
// surface, so the shared script cache is safe (no per-viewer personalization).
// v2 (OF-1, owner 2026-12-11): people seen only on a sister company's queue
// (ORPHAN_SISTER_QUEUE_EXTS_) are left off the list.
const ORPHAN_FIX_INIT_CACHE_KEY = 'orphanFix:init:v2';

function getOrphanFixInit() {
  assertAdmin_();
  const cache = CacheService.getScriptCache();
  try {
    const hit = cache.get(ORPHAN_FIX_INIT_CACHE_KEY);
    if (hit) return JSON.parse(hit);
  } catch (e) { /* best-effort: fall through to a fresh build */ }
  // DATA-6 follow-on (Batch 10): read every dept's roster ONCE -- the orphan
  // scan and the picker's name list used to each walk all the rosters.
  const rosterNames = collectAllRosterNames_();
  // DCA-7: the Pipeline Health tail is read ONCE here and shared by the
  // orphan fold-in and the "list was cut" note.
  let healthRows = null;
  try { healthRows = orphanReadDirectHealthRows_(); } catch (eHealth) { healthRows = null; }
  const stats = {};
  const init = {
    orphans:        computeOrphans_({ rosterNames: rosterNames, directHealthRows: healthRows, stats: stats }),
    // OF-1: how many were left off as sister-company staff, and which queues
    // that means, so the modal can say so rather than hide them silently.
    sisterHidden:   { count: stats.sisterHidden || 0, queues: orphanSisterQueueLabels_() },
    ignored:        readOrphanIgnore_(),
    directCut:      healthRows ? orphanDirectCut_(healthRows) : null,
    rosterNames:    rosterNames,
    departments:    getAllDepartments_(),   // for the add-to-roster dept picker
    aliases:        readAgentAliases_(),
    log:            readOrphanFixLog_(20),
    spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/' + getSpreadsheetId_() + '/edit',
  };
  try { cache.put(ORPHAN_FIX_INIT_CACHE_KEY, JSON.stringify(init), REPORT_CACHE_TTL_SECONDS); }
  catch (e) { /* best-effort */ }
  return init;
}

/**
 * Bust the cached init blob. Called from every public write path so a
 * subsequent cold modal open recomputes orphans / aliases / log. Best-effort.
 */
function bustOrphanFixCache_() {
  try { CacheService.getScriptCache().remove(ORPHAN_FIX_INIT_CACHE_KEY); }
  catch (e) { /* best-effort */ }
}

/**
 * Adds (or re-activates) an entry in Agent Alias Overrides. The
 * CDR pipeline reads this sheet at the start of every build and
 * folds it into the canonical-name map.
 *
 * Does NOT touch DQE Historical Data -- existing orphan rows stay
 * orphaned until the build re-runs OR an admin chooses backfill
 * rename. Use `applyOrphanRename` with `alsoAddAlias=true` for
 * the combined "fix everywhere" workflow.
 */
function addAgentAlias(req) {
  assertAdmin_();
  const oldName = sanitizeAgentName_((req && req.oldName) || '');
  const canonicalName = sanitizeAgentName_((req && req.canonicalName) || '');
  const notes = String((req && req.notes) || '').trim().slice(0, 500);

  if (oldName === canonicalName) {
    throw new Error('Old name and canonical name must differ.');
  }
  assertOnSomeRoster_(canonicalName);
  assertNotOnAnyRoster_(oldName, 'the alias Old Name');   // R8-B2
  assertOrphanFixLogExists_();   // F1/F2: refuse to write without an audit trail

  const admin = Session.getActiveUser().getEmail();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  try {
    upsertAgentAlias_(oldName, canonicalName, admin, notes);
    appendOrphanFixLog_({
      admin:    admin,
      action:   'alias-add',
      fromName: oldName,
      toName:   canonicalName,
      affected: 0,
      notes:    notes,
    });
    bustOrphanFixCache_();
  } finally {
    lock.releaseLock();
  }
  // Item 5a: return the refreshed aliases + log so the client can update in
  // place without a full re-fetch (which would recompute the orphan scan).
  return { added: 1, aliases: readAgentAliases_(), log: readOrphanFixLog_(20) };
}

/**
 * Soft-removes (Active=FALSE) an alias by oldName. Hard deletion
 * is intentionally not exposed via RPC -- if you want to delete
 * the row, edit the sheet directly. Returns the count of rows
 * deactivated (typically 0 or 1; >1 means the sheet has dupe
 * entries for the same oldName, which is itself worth surfacing).
 */
function removeAgentAlias(req) {
  assertAdmin_();
  const oldName = sanitizeAgentName_((req && req.oldName) || '');
  assertOrphanFixLogExists_();   // F1/F2: refuse to write without an audit trail
  const admin = Session.getActiveUser().getEmail();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  let removed = 0;
  try {
    removed = deactivateAgentAlias_(oldName);
    appendOrphanFixLog_({
      admin:    admin,
      action:   'alias-remove',
      fromName: oldName,
      toName:   '',
      affected: removed,
      notes:    '',
    });
    bustOrphanFixCache_();
  } finally {
    lock.releaseLock();
  }
  // Item 5a: return refreshed aliases + log for in-place client update.
  return { removed: removed, aliases: readAgentAliases_(), log: readOrphanFixLog_(20) };
}

// DCA-7 (owner 2026-11-11): the "Not an agent" list. The Direct build names
// EVERY person 8x8 shows on an extension no roster cell lists -- a new hire on
// a new extension, and equally every colleague the roster does not track.
// The admin dismisses the second kind once; the names live in one Script
// Property (a JSON array). It hides ONLY the unlisted-extension entry: the
// same name seen in DQE Historical Data, or on an extension the roster lists
// for someone else (DCA-6), is listed again whatever this says.
const ORPHAN_IGNORE_PROP_ = 'ORPHAN_IGNORE_NAMES';
const ORPHAN_IGNORE_MAX_CHARS_ = 8500;    // a property value holds ~9 KB
const ORPHAN_IGNORE_MAX_PER_CALL_ = 200;

/** The ignored names, sorted. [] when unset or unreadable (fail open: everyone is listed). */
function readOrphanIgnore_() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(ORPHAN_IGNORE_PROP_);
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    const seen = {};
    return list.map(function (n) { return String(n == null ? '' : n).trim(); })
      .filter(function (n) { if (!n || seen[n]) return false; seen[n] = true; return true; })
      .sort();
  } catch (e) {
    return [];
  }
}

/**
 * Admin write (INV-01 carve-out, OrphanFix family): put names on, or take
 * them off, the "Not an agent" list. req = { names: [..] | name, ignored }.
 * Admin gate + name validation + script lock + an Orphan Fix Log row
 * (`ignore` / `unignore`). A name that is on a roster is skipped -- it is not
 * listed as an outlier in the first place.
 */
function setOrphanIgnored(req) {
  assertAdmin_();
  const ignore = !(req && req.ignored === false);
  let raw = (req && req.names) || [];
  if (!Array.isArray(raw)) raw = [raw];
  if (req && req.name != null && req.name !== '') raw = raw.concat([req.name]);
  if (!raw.length) throw new Error('Pick at least one name.');
  if (raw.length > ORPHAN_IGNORE_MAX_PER_CALL_) {
    throw new Error('Too many names in one request (' + raw.length + '); the limit is ' + ORPHAN_IGNORE_MAX_PER_CALL_ + '.');
  }
  const names = [];
  const dedupe = {};
  raw.forEach(function (n) {
    const s = sanitizeAgentName_(n);
    if (!dedupe[s]) { dedupe[s] = true; names.push(s); }
  });
  assertOrphanFixLogExists_();   // audit trail is mandatory on every write path

  const admin = Session.getActiveUser().getEmail();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  let changed = [];
  let skipped = 0;
  try {
    const current = readOrphanIgnore_();
    const set = {};
    current.forEach(function (n) { set[n] = true; });
    if (ignore) {
      const roster = {};
      collectAllRosterNames_().forEach(function (n) { roster[n] = true; });
      names.forEach(function (n) {
        if (roster[n]) { skipped++; return; }
        if (!set[n]) { set[n] = true; changed.push(n); }
      });
    } else {
      names.forEach(function (n) { if (set[n]) { delete set[n]; changed.push(n); } });
    }
    if (changed.length) {
      const next = JSON.stringify(Object.keys(set).sort());
      if (next.length > ORPHAN_IGNORE_MAX_CHARS_) {
        throw new Error('The "Not an agent" list is full (' + current.length + ' names). '
          + 'Restore names that no longer take calls, then try again.');
      }
      PropertiesService.getScriptProperties().setProperty(ORPHAN_IGNORE_PROP_, next);
      appendOrphanFixLog_({
        admin:    admin,
        action:   ignore ? 'ignore' : 'unignore',
        fromName: changed.length === 1 ? changed[0] : '(' + changed.length + ' names)',
        toName:   '',
        affected: changed.length,
        notes:    changed.length === 1 ? '' : changed.join('; ').slice(0, 20000),
      });
      // The Overview nag counts these people; refresh it with the list.
      try { CacheService.getScriptCache().remove(overviewCacheKey_()); }
      catch (e) { /* best-effort */ }
      bustOrphanFixCache_();
    }
  } finally {
    lock.releaseLock();
  }
  return { changed: changed, skipped: skipped, ignored: readOrphanIgnore_(), log: readOrphanFixLog_(20) };
}

/**
 * Backfill rename: walks DQE Historical Data's Agent Name column
 * and rewrites every cell where `agent === fromName` to `toName`.
 * Optionally also adds an Agent Alias Overrides entry so the next
 * pipeline build doesn't re-introduce the orphan.
 *
 * This is THE write path that motivates the security model above.
 * Belt-and-suspenders:
 *   - assertAdmin_ rejects non-admins.
 *   - sanitizeAgentName_ rejects queue sentinels, empty strings,
 *     oversized values.
 *   - fromName must currently exist in DQE Historical Data (no
 *     wasted rewrites; also catches typo'd fromName values).
 *   - toName must be on at least one dept's roster (prevents the
 *     "rename everything to garbage" footgun).
 *   - LockService.tryLock serializes concurrent admin / build.
 *   - All writes happen in a single setValues() call so a partial
 *     failure doesn't leave the column half-renamed.
 *   - Every successful run appends to Orphan Fix Log BEFORE
 *     returning.
 */
function applyOrphanRename(req) {
  assertAdmin_();
  const fromName = sanitizeAgentName_((req && req.fromName) || '');
  const toName = sanitizeAgentName_((req && req.toName) || '');
  const alsoAddAlias = !!(req && req.alsoAddAlias);
  const notes = String((req && req.notes) || '').trim().slice(0, 500);

  if (fromName === toName) {
    throw new Error('fromName and toName must differ.');
  }
  assertOnSomeRoster_(toName);
  // R8-B2: a fromName that is a LIVE roster name would bulk-rewrite that
  // agent's historical rows away (and, with alsoAddAlias, reroute all
  // their future builds). Same merge escape hatch: de-roster first.
  assertNotOnAnyRoster_(fromName, 'the rename source (fromName)');
  // F1/F2: pre-flight the audit sheet BEFORE the irreversible
  // renameHistoricalAgent_ below, so a missing Orphan Fix Log can never
  // leave a bulk DQE Agent-column rewrite with no audit record.
  assertOrphanFixLogExists_();
  // A-1: when the alias will ALSO be written, pre-flight ITS sheet too.
  // upsertAgentAlias_ throws on a missing Agent Alias Overrides sheet, and
  // that throw used to land AFTER the rename had committed but BEFORE the
  // appendOrphanFixLog_ call -- an irreversible bulk rewrite with no audit
  // row, no cache bust, and no Neon mirror. setup() explicitly tolerates
  // partial sheet creation, so "Log exists, Alias sheet doesn't" is a
  // reachable state.
  if (alsoAddAlias && !openSpreadsheet_().getSheetByName(SHEETS.AGENT_ALIAS_OVERRIDES)) {
    throw new Error('Agent Alias Overrides sheet missing -- run setup() before applying '
      + 'a rename with an alias (checked BEFORE the rename so no unaudited write can happen).');
  }

  const admin = Session.getActiveUser().getEmail();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('Could not acquire script lock; try again.');

  let affected = 0;
  let aliasAdded = false;
  // EGC-5 (cycle 262, scan F45): the alias write comes AFTER the irreversible
  // rename and BEFORE its audit row, so a throw there (a Sheets timeout) left
  // a bulk rewrite with no Orphan Fix Log row, no cache bust and no Neon
  // mirror, and told the admin it had failed. It is recorded instead: the
  // audit row says the alias is missing, and so does the response.
  let aliasError = '';
  const addAlias = function () {
    try { upsertAgentAlias_(fromName, toName, admin, notes); aliasAdded = true; }
    catch (ae) {
      aliasError = String((ae && ae.message) || ae).slice(0, 200);
      Logger.log('applyOrphanRename: the rename stands but the alias was not written: ' + aliasError);
    }
  };
  const aliasNote = function () { return aliasError ? ' | ALIAS NOT ADDED (' + aliasError + ') -- add it, or future imports use the old name' : ''; };
  let neonRename = null;
  const neonConfigured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST');
  let collisionDates = [];
  try {
    const renameOut = {};
    affected = renameHistoricalAgent_(fromName, toName, renameOut);
    collisionDates = renameOut.collisionDates || [];
    // PC-4: the colliding days stay under fromName on BOTH stores (Neon's
    // NOT EXISTS guard skips the same days), named in every audit row.
    const collisionNote = collisionDates.length
      ? ' | ' + collisionDates.length + ' day(s) left under "' + fromName + '" because "' + toName
        + '" already has a row that day (merge them deliberately: cdr-report previewDqeDuplicateMerge / '
        + 'repairDqeDuplicateMerge, #56): ' + collisionDates.slice(0, 20).join(', ')
        + (collisionDates.length > 20 ? ', ...' : '')
      : '';
    if (affected === 0) {
      // S2B-4: nothing left on the SHEET is exactly the state a FAILED Neon
      // mirror leaves behind (the sheet rename committed, the Neon one did
      // not) -- and with DQE_READ_SOURCE=neon the orphan is still listed, so
      // the admin retries. That retry used to throw here, before Neon, so a
      // failed mirror could never be repaired from the UI. Now: a Neon-only
      // retry, audited as its own `neon-rename` row. Nothing on either side
      // is still the original error.
      const retry = neonConfigured ? renameAgentInNeon_(fromName, toName) : null;
      // PC-4: a Neon retry that renamed NOTHING because every remaining orphan
      // row is a colliding day used to log "0 renamed" and look like a no-op
      // the admin could never get past. Those days are now reported instead.
      const neonDid = !!(retry && (retry.renamed > 0 || (retry.skipped > 0 && !collisionDates.length)));
      if (!neonDid && !collisionDates.length) {
        throw new Error('No rows in DQE Historical Data have agent name "'
                        + fromName + '". Nothing renamed.'
                        + (neonConfigured && !retry ? ' (The Neon mirror could not be reached either -- try again later.)' : ''));
      }
      if (alsoAddAlias) {
        addAlias();
        // Nothing was changed anywhere: the alias WAS the request, so its
        // failure is the request's.
        if (aliasError && !neonDid) throw new Error(aliasError);
      }
      if (neonDid) {
        appendOrphanFixLog_({
          admin: admin, action: 'neon-rename', fromName: fromName, toName: toName, affected: 0,
          notes: notes + orphanNeonNote_(retry, true) + (aliasAdded ? ' | alias added' : '') + aliasNote() + collisionNote,
        });
      } else if (aliasAdded) {
        // Nothing renamed (only colliding days remain) -- the alias still
        // steers future builds; audit it as the alias write it is.
        appendOrphanFixLog_({
          admin: admin, action: 'alias-add', fromName: fromName, toName: toName, affected: 0,
          notes: notes + collisionNote,
        });
      }
      neonRename = retry;
    } else {
      if (alsoAddAlias) addAlias();
      // S2B-3: the audit row lands BEFORE the Neon mirror. The mirror opens a
      // connection that can hang past the execution ceiling (the open
      // hanging-connect problem), and a kill skips every catch -- so the
      // row written after it could be lost, leaving the irreversible sheet
      // rename unaudited. The Neon OUTCOME follows as its own append-only
      // `neon-rename` row (INV-47), so nothing is overwritten.
      appendOrphanFixLog_({
        admin:    admin,
        action:   aliasAdded ? 'rename+alias' : 'rename',
        fromName: fromName,
        toName:   toName,
        affected: affected,
        notes:    notes + aliasNote() + (neonConfigured ? ' | Neon: mirror follows (see the neon-rename row)' : '') + collisionNote,
      });
      // Best-effort: mirror the rename into Neon's dqe_history so it isn't
      // lost once aged rows drop from the sheet. Never throws -- the sheet
      // rename above is the authoritative action today. null = Neon not
      // configured on this project, or the write failed (logged inside).
      neonRename = renameAgentInNeon_(fromName, toName);
      if (neonConfigured) {
        try {
          appendOrphanFixLog_({
            admin: admin, action: 'neon-rename', fromName: fromName, toName: toName, affected: 0,
            notes: orphanNeonNote_(neonRename, false),
          });
        } catch (le) { Logger.log('applyOrphanRename: neon-rename audit row failed: ' + le); }
      }
    }
    // Bust the single fixed-key Overview cache so the change shows
    // up immediately on the landing page. Per-(dept, range) caches
    // TTL out naturally (REPORT_CACHE_TTL_SECONDS, 6h since R24).
    try { CacheService.getScriptCache().remove(overviewCacheKey_()); }
    catch (e) { /* best-effort */ }
    bustOrphanFixCache_();
  } finally {
    lock.releaseLock();
  }
  return {
    renamed: affected,
    aliasAdded: aliasAdded,
    aliasError: aliasError || undefined,   // EGC-5: the rename stands, the alias does not (absent when fine)
    // Forward-looking Neon mirror result (null when Neon isn't configured
    // on this project). neonSkipped > 0 = conflict rows left for later
    // reconciliation (see renameAgentInNeon_).
    neonRenamed: neonRename ? neonRename.renamed : null,
    neonSkipped: neonRename ? neonRename.skipped : null,
    // PC-4: days left under fromName because toName already had a row that
    // day (the modal warns and names the merge runbook).
    collisionDates: collisionDates,
    // Item 5a: refreshed aliases + log so the client updates in place
    // (removes the fixed orphan, refreshes the aliases/log panels) without
    // a full re-fetch that would recompute the orphan scan.
    aliases: readAgentAliases_(),
    log:     readOrphanFixLog_(20),
  };
}

/**
 * Adds an orphan to a dept's DO NOT EDIT! roster column as a NEW
 * employee ("Name, ext1, ext2" cell appended below the column's last
 * entry). Full INV-01 data-mutation treatment: admin gate, validation,
 * LockService, audit row (action 'roster-add').
 *
 * Validation:
 *   - name: sanitizeAgentName_ (non-empty, length cap, no queue
 *     sentinels) + no comma (the cell format is comma-delimited,
 *     INV-03) + must NOT already be on any roster (that case is a
 *     rename/alias, not an add).
 *   - department: must match a real roster column header byte-exact.
 *   - extensions: REQUIRED, one or more digit-only tokens.
 */
function addOrphanToRoster(req) {
  assertAdmin_();
  const name = sanitizeAgentName_((req && req.name) || '');
  if (name.indexOf(',') !== -1) {
    throw new Error('Agent name cannot contain a comma — the roster cell format is "Name, ext1, ext2".');
  }
  const department = String((req && req.department) || '').trim();
  if (!department) throw new Error('Pick a department.');
  if (getAllDepartments_().indexOf(department) === -1) {
    throw new Error('Unknown department: "' + department + '".');
  }
  const rawExts = (req && req.extensions) || '';
  const exts = (Array.isArray(rawExts) ? rawExts : String(rawExts).split(','))
    .map(function (s) { return String(s).trim(); })
    .filter(function (s) { return !!s; });
  if (!exts.length) {
    throw new Error('At least one extension is required — queue matching depends on it.');
  }
  exts.forEach(function (e) {
    if (!/^\d+$/.test(e)) {
      throw new Error('Extensions must be digits only ("' + e + '" is not).');
    }
  });
  if (collectAllRosterNames_().indexOf(name) !== -1) {
    throw new Error('"' + name + '" is already on a roster. Use the rename/alias flow instead.');
  }
  const notes = String((req && req.notes) || '').trim().slice(0, 500);
  assertOrphanFixLogExists_();   // audit trail is mandatory on every write path

  const admin = Session.getActiveUser().getEmail();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Could not acquire script lock; try again.');
  let cell = '';
  try {
    cell = appendRosterEntry_(department, name, exts);
    appendOrphanFixLog_({
      admin:    admin,
      action:   'roster-add',
      fromName: name,
      toName:   department,
      affected: 0,
      notes:    ('exts: ' + exts.join(', ') + (notes ? ' | ' + notes : '')).slice(0, 500),
    });
    // New roster member changes dept rosters / active counts on the
    // Overview immediately; per-(dept, range) caches TTL out.
    try { CacheService.getScriptCache().remove(overviewCacheKey_()); }
    catch (e) { /* best-effort */ }
    bustOrphanFixCache_();
  } finally {
    lock.releaseLock();
  }
  // Item 5a: refreshed log so the client updates in place (the newly-rostered
  // agent drops off the orphan list, the log panel refreshes) without a full
  // re-fetch. rosterNames also changes -- return it so the roster picker /
  // "already on roster" guard stay current in the open modal.
  return {
    added:       1,
    cell:        cell,
    rosterNames: collectAllRosterNames_(),
    log:         readOrphanFixLog_(20),
  };
}

// -- Read helpers (read-only; trailing underscore) ----------------

/**
 * Walks DQE Historical Data, returns one entry per agent name that
 * (a) is not a queue sentinel, (b) is not on any dept's roster.
 * Each entry includes the row count + last-seen date + up to 3
 * sample dept queue-extensions observed (helps the admin figure
 * out which roster the orphan likely belongs on).
 *
 * DCA-6: plus the people the Direct build names on a roster extension who
 * are on no roster (see the fold-in at the end). Those entries carry
 * `directExt` / `directListedFor` / `directCalls`; one who takes no queue
 * calls has `rows: 0`.
 *
 * Bounded to the last ORPHAN_LOOKBACK_DAYS to keep the scan cheap
 * on large history sheets.
 */
const ORPHAN_LOOKBACK_DAYS = 180;

// OF-1 (owner 2026-12-11): queue extensions that belong to a SISTER company.
// Its staff are rung through these queues, so they reach DQE Historical Data,
// but they are on no Universal Med Supply roster and never will be -- listing
// them buried the real outliers. A name is left off only when EVERY queue
// extension its rows carry is one of these; anyone also seen on one of our
// queues is still listed. Key = the extension as DQE col D holds it.
const ORPHAN_SISTER_QUEUE_EXTS_ = Object.freeze({
  '782': 'UDC_A_Q_Main (Universal Dialysis)',
});

function orphanSisterQueueLabels_() {
  return Object.keys(ORPHAN_SISTER_QUEUE_EXTS_).map(function (ext) {
    return { ext: ext, label: ORPHAN_SISTER_QUEUE_EXTS_[ext] };
  });
}

function computeOrphans_(opts) {
  // DATA-6 (broad-scan 2026-09-23, Batch 9): a caller that has ALREADY loaded
  // every dept's roster (the Overview, on each cache miss) passes the names in
  // instead of this re-reading the roster sheet once per department.
  const rosterSet = {};
  ((opts && opts.rosterNames) || collectAllRosterNames_()).forEach(function (n) { rosterSet[n] = true; });

  // Cutoff iso = today - ORPHAN_LOOKBACK_DAYS in script TZ.
  const cutoff = new Date(Date.now() - ORPHAN_LOOKBACK_DAYS * 86400000);
  const cutoffIso = Utilities.formatDate(cutoff, TZ, 'yyyy-MM-dd');

  const byName = {};   // name -> { rows, lastSeen, exts: { ext: true } }
  const accept = function (dateIso, agentRaw, extCell) {
    if (!dateIso || dateIso < cutoffIso) return;
    const agent = String(agentRaw || '').trim();
    if (!agent) return;
    if (/^A_Q_/.test(agent) || agent === 'Backup CSR') return;
    if (rosterSet[agent]) return;
    let e = byName[agent];
    if (!e) {
      e = { rows: 0, lastSeen: '', exts: {}, sister: false, ours: false };
      byName[agent] = e;
    }
    e.rows++;
    if (dateIso > e.lastSeen) e.lastSeen = dateIso;
    const exts = parseExtensions_(extCell);
    // OF-1: over EVERY extension, not just the three kept as a sample. A row
    // with no extension counts for neither side.
    for (let k = 0; k < exts.length; k++) {
      if (Object.prototype.hasOwnProperty.call(ORPHAN_SISTER_QUEUE_EXTS_, exts[k])) e.sister = true;
      else e.ours = true;
    }
    for (let j = 0; j < exts.length && Object.keys(e.exts).length < 3; j++) {
      e.exts[exts[j]] = true;
    }
  };

  // B-2 DAL cutover (see alertRowsForDate_). Left on the sheet when the other
  // DQE readers were cut over: on the neon path with an aged sheet the orphan
  // list would silently empty, which reads as "no orphans to fix" and also
  // stops the admin-only Overview orphan nag from ever firing. The upper bound
  // is deliberately open-ended so the window matches the sheet scan's
  // "everything on or after the cutoff" exactly, with no clock-skew clipping.
  const dqeSource = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  const neonCapable = (dqeSource === 'neon' && typeof neonFetchDqeRows_ === 'function');
  let usedNeon = false;
  if (neonCapable) {
    try {
      const dalRows = neonFetchDqeRows_(cutoffIso, '9999-12-31');
      if (neonDqeRowsUsable_(dalRows)) {
        for (let i = 0; i < dalRows.length; i++) {
          accept(dalRows[i].dateIso, dalRows[i].agent, dalRows[i].queueExt);
        }
        usedNeon = true;
      }
    } catch (e) {
      Logger.log('computeOrphans_: neon read failed, falling back to sheet: '
        + (e && e.message ? e.message : e));
      usedNeon = false;
    }
  }

  // DCA-6: an empty DQE window no longer returns early -- the direct-line
  // fold-in below still has people to add.
  const scanSheet = function () {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.HISTORICAL);
    if (!sheet) return;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return;
    const ssTZ = ss.getSpreadsheetTimeZone();
    // Read Date + Agent + QueueExt cols only.
    const numCols = Math.max(
      HISTORICAL_COLS.DATE, HISTORICAL_COLS.AGENT, HISTORICAL_COLS.QUEUE_EXT
    );
    // DATA-6: a min/max SPAN over the lookback, not the whole sheet. This read
    // ran on every Overview cache miss (the orphan nag) and pulled cols A..D for
    // all of history to keep the last ORPHAN_LOOKBACK_DAYS. The span comes from
    // the shared per-execution date-column memo (R44), which the Overview's own
    // DQE read has usually filled already; the per-row cutoff in accept() STAYS,
    // since the sheet is not reliably date-ordered (the span only bounds the read).
    const span = dqeWindowRowSpan_(sheet, lastRow, cutoffIso, '9999-12-31', ssTZ);
    if (!span) return;
    const values = sheet.getRange(span.startRow, 1, span.numRows, numCols).getValues();
    for (let i = 0; i < values.length; i++) {
      accept(rowDateIso_(values[i][HISTORICAL_COLS.DATE - 1], ssTZ),
             values[i][HISTORICAL_COLS.AGENT - 1],
             values[i][HISTORICAL_COLS.QUEUE_EXT - 1]);
    }
  };
  if (!usedNeon) scanSheet();
  // OF-1: leave off anyone seen ONLY on a sister company's queue.
  const sisterOnly = {};
  Object.keys(byName).forEach(function (name) {
    if (byName[name].sister && !byName[name].ours) {
      sisterOnly[name] = true;
      delete byName[name];
    }
  });
  // DCA-6 (owner 2026-11-11): people 8x8 names on a ROSTER extension who are
  // on no roster -- the new hire on a former employee's extension. Their
  // direct calls are credited to no one, and someone who takes no QUEUE calls
  // never reaches DQE Historical Data, so the scan above cannot see them. The
  // Direct build names them on its Pipeline Health rows; fold them in here so
  // the Outlier Fix list and the Overview nag cover them. Best-effort: a
  // failed read costs these entries, never the DQE orphans.
  try {
    const aliased = {};
    readAgentAliases_().forEach(function (a) { if (a.active) aliased[a.oldName] = true; });
    const direct = (opts && opts.directUnrostered)
      || orphanDirectFromHealthRows_((opts && opts.directHealthRows) || orphanReadDirectHealthRows_(), cutoffIso);
    // DCA-7: an entry with no `listedFor` is a person on an extension NO
    // roster cell lists. That includes staff the roster does not track, so
    // the admin's "Not an agent" list hides those entries -- and only those.
    const ignored = {};
    readOrphanIgnore_().forEach(function (n) { ignored[n] = true; });
    direct.forEach(function (d) {
      if (rosterSet[d.name] || aliased[d.name]) return;   // since fixed: rostered, or mapped to a roster name
      if (!d.listedFor && ignored[d.name]) return;
      // OF-1: sister-company staff on an extension no roster lists stay off
      // too. One on an extension OUR roster lists is still listed -- that
      // touches our own people's direct-call credit.
      if (!d.listedFor && sisterOnly[d.name]) return;
      if (/^A_Q_/.test(d.name) || d.name === 'Backup CSR') return;
      let e = byName[d.name];
      if (!e) e = byName[d.name] = { rows: 0, lastSeen: '', exts: {} };
      if (d.dateIso > e.lastSeen) e.lastSeen = d.dateIso;
      const x = e.direct || (e.direct = { ext: d.ext, listedFor: d.listedFor, calls: 0, lastSeen: '' });
      x.calls += d.calls;
      if (d.dateIso >= x.lastSeen) { x.lastSeen = d.dateIso; x.ext = d.ext; x.listedFor = d.listedFor; }
    });
  } catch (eDirect) {
    Logger.log('computeOrphans_: direct-line (DCA-6) read failed: ' + (eDirect && eDirect.message ? eDirect.message : eDirect));
  }
  if (opts && opts.stats) {
    opts.stats.sisterHidden = Object.keys(sisterOnly).filter(function (n) { return !byName[n]; }).length;
  }
  // DCA-7: a person known ONLY from an unlisted extension sorts after
  // everyone else -- there can be many, and they must not bury the rest.
  const unlistedOnly = function (name) {
    const e = byName[name];
    return (!e.rows && e.direct && !e.direct.listedFor) ? 1 : 0;
  };
  return Object.keys(byName).sort(function (a, b) {
    return (unlistedOnly(a) - unlistedOnly(b)) || (a < b ? -1 : (a > b ? 1 : 0));
  }).map(function (name) {
    const out = {
      name:       name,
      rows:       byName[name].rows,
      lastSeen:   byName[name].lastSeen,
      sampleExts: Object.keys(byName[name].exts).sort(),
    };
    const dx = byName[name].direct;
    if (dx) {
      // Their OWN extension (what the roster cell needs), who the roster
      // lists it for, and the direct calls that went uncredited.
      out.directExt = dx.ext;
      out.directListedFor = dx.listedFor;
      out.directCalls = dx.calls;
      if (!dx.listedFor) out.directUnlisted = true;   // DCA-7
    }
    return out;
  });
}

// DCA-6: the Direct build's note tail (cdr-import/directCallMetrics.js::
// dcUnrosteredNote_ writes it; orphan-direct-line.test.js keeps the two in step).
const ORPHAN_DIRECT_TAG_ = 'unrostered=';
const ORPHAN_DIRECT_CUT_MARK_ = '+';   // DCA-7: the tail's "some were left off" row
const ORPHAN_DIRECT_STEPS_ = { 'processIntegratedHistory:Direct': true, 'bulkBackfill:Direct': true };
// Newest Pipeline Health rows searched. The Direct build logs once per
// imported date, so this reaches back a few weeks -- enough for a person who
// is still unrostered (they are named again every day they take a call).
const ORPHAN_DIRECT_SCAN_ROWS_ = 1200;
const ORPHAN_DIRECT_MONTHS_ = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
                                Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };

/** The newest Pipeline Health rows as { step, status, notes }, NEWEST FIRST. [] when the sheet is absent. */
function orphanReadDirectHealthRows_() {
  const sheet = openSpreadsheet_().getSheetByName(SHEETS.PIPELINE_HEALTH);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const startRow = Math.max(2, lastRow - ORPHAN_DIRECT_SCAN_ROWS_ + 1);
  // Timestamp | Step | Status | Rows | Duration (ms) | Notes
  const grid = sheet.getRange(startRow, 2, lastRow - startRow + 1, 5).getValues();
  const out = [];
  for (let i = grid.length - 1; i >= 0; i--) {
    out.push({ step: String(grid[i][0] || ''), status: String(grid[i][1] || ''), notes: String(grid[i][4] || '') });
  }
  return out;
}

/**
 * PURE. Pipeline Health rows (NEWEST FIRST) -> one { dateIso, list } per
 * imported date, newest date first, `list` being that date's parsed note tail
 * ([] when the row has none). The NEWEST successful Direct row for a date
 * speaks for that date -- so a re-import after the person was rostered (a row
 * with no tail) clears it, and a date imported twice is not counted twice.
 * Rows of other steps, failures and unparseable tails are skipped.
 */
function orphanDirectTails_(rows) {
  const seenDate = {};
  const out = [];
  (rows || []).forEach(function (r) {
    if (!r || !ORPHAN_DIRECT_STEPS_[r.step] || String(r.status).toLowerCase() !== 'success') return;
    const notes = String(r.notes || '');
    const m = /^[A-Za-z]{3} ([A-Za-z]{3}) (\d{2}) (\d{4})/.exec(notes);   // the writers' dateObj.toDateString() prefix
    if (!m || !ORPHAN_DIRECT_MONTHS_[m[1]]) return;
    const dateIso = m[3] + '-' + ORPHAN_DIRECT_MONTHS_[m[1]] + '-' + m[2];
    if (seenDate[dateIso]) return;
    seenDate[dateIso] = true;
    let list = [];
    const at = notes.lastIndexOf('| ' + ORPHAN_DIRECT_TAG_);
    if (at !== -1) {
      try { list = JSON.parse(notes.slice(at + 2 + ORPHAN_DIRECT_TAG_.length)); } catch (e) { return; }
      if (!Array.isArray(list)) return;
    }
    out.push({ dateIso: dateIso, list: list });
  });
  return out;
}

/**
 * PURE (DCA-6). Pipeline Health rows (NEWEST FIRST) -> the off-roster people
 * the Direct build named: [{ name, ext, listedFor, calls, dateIso }].
 * `listedFor` is '' for a person on an extension no roster cell lists
 * (DCA-7). Dates before `cutoffIso` are skipped.
 */
function orphanDirectFromHealthRows_(rows, cutoffIso) {
  const out = [];
  orphanDirectTails_(rows).forEach(function (t) {
    if (cutoffIso && t.dateIso < cutoffIso) return;
    t.list.forEach(function (x) {
      if (!Array.isArray(x)) return;
      const name = String(x[0] == null ? '' : x[0]).trim();
      const ext = String(x[1] == null ? '' : x[1]).trim();
      if (!name || !/^\d{1,6}$/.test(ext)) return;   // also drops the DCA-7 "+" cut marker
      out.push({ name: name, ext: ext, listedFor: String(x[2] == null ? '' : x[2]).trim(),
                 calls: Math.max(0, Number(x[3]) || 0), dateIso: t.dateIso });
    });
  });
  return out;
}

/**
 * PURE (DCA-7). The newest imported date whose Direct note was CUT -- the
 * build lists at most a fixed number of people on unlisted extensions and
 * ends the tail with ["+", "", "", <left off>] when it left some off.
 * { dateIso, n } or null. Only the newest date is read: an older cut is
 * history once a later import fit.
 */
function orphanDirectCut_(rows) {
  const tails = orphanDirectTails_(rows);
  if (!tails.length) return null;
  const t = tails[0];
  for (let i = 0; i < t.list.length; i++) {
    const x = t.list[i];
    if (Array.isArray(x) && x[0] === ORPHAN_DIRECT_CUT_MARK_ && !x[1] && Number(x[3]) > 0) {
      return { dateIso: t.dateIso, n: Number(x[3]) };
    }
  }
  return null;
}

function collectAllRosterNames_() {
  const seen = {};
  const out = [];
  getAllDepartments_().forEach(function (d) {
    getRosterForDepartment_(d).names.forEach(function (n) {
      if (!seen[n]) { seen[n] = true; out.push(n); }
    });
  });
  return out.sort();
}

function readAgentAliases_() {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.AGENT_ALIAS_OVERRIDES);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const rows = sheet.getRange(2, 1, lastRow - 1, AGENT_ALIAS_OVERRIDES_HEADERS.length).getValues();
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const oldName = String(rows[i][0] || '').trim();
    const canonicalName = String(rows[i][1] || '').trim();
    if (!oldName || !canonicalName) continue;
    const rawActive = rows[i][2];
    const active = !(rawActive === false || rawActive === 'FALSE' || rawActive === 'false'
                  || rawActive === 0 || rawActive === 'no' || rawActive === 'No');
    out.push({
      oldName:       oldName,
      canonicalName: canonicalName,
      active:        active,
      addedBy:       String(rows[i][3] || ''),
      addedAt:       rows[i][4] instanceof Date
                       ? Utilities.formatDate(rows[i][4], TZ, 'yyyy-MM-dd HH:mm')
                       : String(rows[i][4] || ''),
      notes:         String(rows[i][5] || ''),
    });
  }
  return out;
}

function readOrphanFixLog_(maxRows) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ORPHAN_FIX_LOG);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const startRow = Math.max(2, lastRow - maxRows + 1);
  const rows = sheet.getRange(startRow, 1, lastRow - startRow + 1,
                              ORPHAN_FIX_LOG_HEADERS.length).getValues();
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    out.push({
      timestamp: r[0] instanceof Date
        ? Utilities.formatDate(r[0], TZ, 'yyyy-MM-dd HH:mm')
        : String(r[0] || ''),
      admin:        String(r[1] || ''),
      action:       String(r[2] || ''),
      fromName:     String(r[3] || ''),
      toName:       String(r[4] || ''),
      affectedRows: r[5] === '' || r[5] == null ? null : r[5],
      notes:        String(r[6] || ''),
    });
  }
  return out;
}

// -- Write helpers (trailing underscore; RPC-unreachable) ---------

/**
 * Renames every row in DQE Historical Data whose Agent Name
 * column matches fromName. Single bulk read + single bulk write
 * so the column is atomic from any reader's perspective.
 * Returns the number of rows changed.
 *
 * F-22 (rename-vs-build race): LockService is PER-SCRIPT-PROJECT, so
 * this write cannot be serialized against the cdr-import / cdr-report
 * daily builds (other projects, same workbook). A force re-import
 * DELETES a date's rows mid-flight -- rows below shift up, and writing
 * this function's stale column snapshot back would misalign agent
 * names against every shifted row's other columns. Mitigation:
 * RE-VERIFY immediately before writing -- if the sheet's row count or
 * ANY cell of the agent column changed since the snapshot, abort with
 * a retry message instead of writing. This shrinks the unguarded
 * window from read -> compute -> write to the back-to-back re-read ->
 * write RPCs; it is a mitigation, not a serialization.
 */
// PC-4 (broad-scan 2026-10-12, owner: skip collisions + warn). A day that
// already has a row under `toName` is SKIPPED: renaming the orphan's row too
// made two (date, toName) rows, which every sheet reader sums (double count)
// while the Neon mirror skips that day on its unique key -- the two stores
// then disagreed forever and the orphan could never be cleared. Both stores
// now rename exactly the non-colliding days, and the colliding days are
// reported (out.collisionDates) for a deliberate merge
// (cdr-report previewDqeDuplicateMerge / repairDqeDuplicateMerge, #56).
function orphanDayKey_(disp) {
  const t = String(disp == null ? '' : disp).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2) : t;
}

function renameHistoricalAgent_(fromName, toName, out) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.HISTORICAL);
  if (!sheet) throw new Error('Historical sheet not found.');
  const lastRow = sheet.getLastRow();
  if (out) out.collisionDates = [];
  if (lastRow < 2) return 0;
  const range = sheet.getRange(2, HISTORICAL_COLS.AGENT, lastRow - 1, 1);
  const original = range.getValues();
  const days = sheet.getRange(2, HISTORICAL_COLS.DATE, lastRow - 1, 1).getDisplayValues();
  const toDays = {};
  for (let i = 0; i < original.length; i++) {
    if (String(original[i][0] || '').trim() === toName) toDays[orphanDayKey_(days[i][0])] = true;
  }
  const collided = {};
  const updated = new Array(original.length);
  let affected = 0;
  // S2B-7 (broad-scan 2026-09-23): the whole column is written back in ONE
  // setValues (atomicity), so every cell passes through sheetSafeCell_: an
  // UNCHANGED cell that was stored as apostrophe-neutralized text ("=X" read
  // back without its apostrophe) was re-armed as a live formula by the
  // round trip (the R8-3 mechanism), and a formula-leading toName was written
  // raw. The apostrophe is a Sheets text marker, not content, so every reader
  // still sees the exact name (INV-04).
  for (let i = 0; i < original.length; i++) {
    const dayKey = orphanDayKey_(days[i][0]);
    if (String(original[i][0] || '').trim() === fromName && toDays[dayKey]) {
      collided[dayKey] = true;   // PC-4: left under fromName (see above)
      updated[i] = [sheetSafeCell_(original[i][0])];
    } else if (String(original[i][0] || '').trim() === fromName) {
      updated[i] = [sheetSafeCell_(toName)];
      affected++;
    } else {
      updated[i] = [sheetSafeCell_(original[i][0])];
    }
  }
  if (out) out.collisionDates = Object.keys(collided).sort();
  if (affected === 0) return 0;

  const raceMsg = 'DQE Historical Data changed while preparing the rename — '
    + 'a build or import is likely running (the daily builds live in other '
    + 'script projects, so the lock here cannot serialize against them). '
    + 'Nothing was written; retry in a minute.';
  if (sheet.getLastRow() !== lastRow) throw new Error(raceMsg);
  const recheck = range.getValues();
  for (let i = 0; i < recheck.length; i++) {
    if (String(recheck[i][0] || '') !== String(original[i][0] || '')) {
      throw new Error(raceMsg);
    }
  }

  range.setValues(updated);
  return affected;
}

/**
 * Appends "Name, ext1, ext2" to the bottom of `department`'s roster
 * column. Column located by the SAME first-blank-terminated header scan
 * the readers use (getAllDepartments_ / getRosterForDepartment_), so a
 * write can never land outside the dept block. The target row is the
 * first row after the column's LAST non-empty cell (other columns may
 * be longer or shorter; row position is per-column). Returns the A1
 * notation of the written cell for the audit trail / client toast.
 */
function appendRosterEntry_(department, name, exts) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ROSTER);
  if (!sheet) throw new Error('Roster sheet (DO NOT EDIT!) not found.');
  const lastCol = sheet.getLastColumn();
  if (lastCol < ROSTER.DEPT_FIRST_COL) throw new Error('Roster sheet has no dept columns.');

  const headerRow = sheet
    .getRange(ROSTER.HEADER_ROW, ROSTER.DEPT_FIRST_COL,
              1, lastCol - ROSTER.DEPT_FIRST_COL + 1)
    .getValues()[0];
  let col = -1;
  for (let i = 0; i < headerRow.length; i++) {
    const v = String(headerRow[i] || '').trim();
    if (!v) break;   // first blank ends the dept block (insurance block is past it)
    if (v === department) { col = ROSTER.DEPT_FIRST_COL + i; break; }
  }
  if (col === -1) throw new Error('Department column "' + department + '" not found on the roster sheet.');

  // First row below the column's last non-empty cell.
  const lastRow = Math.max(sheet.getLastRow(), ROSTER.DATA_START_ROW);
  const colValues = sheet.getRange(ROSTER.DATA_START_ROW, col,
                                   lastRow - ROSTER.DATA_START_ROW + 1, 1).getValues();
  let writeRow = ROSTER.DATA_START_ROW;
  for (let r = colValues.length - 1; r >= 0; r--) {
    if (String(colValues[r][0] || '').trim() !== '') {
      writeRow = ROSTER.DATA_START_ROW + r + 1;
      break;
    }
  }
  const target = sheet.getRange(writeRow, col);
  // CORE-7: neutralize a formula-leading name -- this cell lands on the
  // roster every dashboard consumer parses (parseRosterCell_ reads the
  // stored string back unchanged; the apostrophe is formatting only).
  target.setValue(sheetSafeCell_(name + ', ' + exts.join(', ')));
  bustRosterMemo_();   // DL-7: a later read in THIS execution must see the new entry
  return target.getA1Notation();
}

/**
 * Best-effort mirror of a rename into Neon's `dqe_history` so the change
 * isn't lost once aged rows are dropped from the sheet (forward-looking
 * for the Neon read-back). This is the dashboard's ONLY Neon write path;
 * it needs the `script.external_request` OAuth scope (appsscript.json) and
 * the NEON_HOST/NEON_DB/NEON_USER/NEON_PASS Script Properties on THIS
 * project (same values the import/report projects use).
 *
 * Conflict handling: `dqe_history` has a unique constraint that includes
 * (call_date, agent_name), so renaming a row to a name that ALREADY has a
 * row that same day would violate it (the sheet tolerates the dual rows by
 * summing; Neon can't). We rename only rows whose (call_date, toName) slot
 * is free and LEAVE the conflicting rows under `fromName`, returning the
 * skipped count. Those few are reconciled later (Phase 3.3) or by a manual
 * merge -- not silently destroyed.
 *
 * Never throws: a missing config, an unreachable Neon, or any SQL error
 * returns null so the sheet rename (the authoritative action today) still
 * succeeds. Returns { renamed, skipped } on success, or null when Neon
 * isn't configured / the write failed.
 */
var ORPHAN_NEON_STMT_TIMEOUT_S_ = 30;   // S2B-3: bounds each rename statement (NTQ-2: 60 was refused, so the mirror never ran)

/** S2B-3/S2B-4: the Neon outcome in an Orphan Fix Log `neon-rename` row. */
function orphanNeonNote_(res, isRetry) {
  if (!res) return 'Neon: write failed or unreachable (see log) -- re-run the same rename to retry the mirror';
  return 'Neon' + (isRetry ? ' retry' : '') + ': ' + res.renamed + ' renamed'
    + (res.skipped ? ', ' + res.skipped + ' conflict-skipped' : '');
}

function renameAgentInNeon_(fromName, toName) {
  var props = PropertiesService.getScriptProperties();
  var host = props.getProperty('NEON_HOST');
  if (!host) {
    Logger.log('renameAgentInNeon_: NEON_HOST not set on the dashboard project — skipping Neon rename.');
    return null;
  }
  var conn;
  try {
    // S2B-3: the SHARED dashboard connection (NeonRead.gs) instead of a
    // private JDBC connect -- it carries the per-execution down-memo
    // (a Neon found unreachable earlier in this execution is not dialled
    // again) and keeps the no-timeout-params rule in ONE place. Statements
    // are bounded with setQueryTimeout below; there is no supported
    // connect-level timeout (docs/neon-layer.md).
    conn = getDashboardNeonConn_();
    if (!conn) return null;

    // F11: run the conflict-safe rename AND the skip-count inside ONE
    // transaction so the rename is atomic (all-or-nothing on error -- no
    // half-renamed mirror) and the counts come from a consistent snapshot
    // rather than a separate pre-count a concurrent import insert could skew.
    conn.setAutoCommit(false);
    try {
      // Conflict-skip rename (see docstring). NOT EXISTS keyed on
      // (call_date, agent_name) -- the near-certain uq_dqe_history columns;
      // if the real key is broader this just skips a little more, never errors.
      var upStmt = conn.prepareStatement(
        'UPDATE dqe_history t SET agent_name = ? ' +
        'WHERE t.agent_name = ? ' +
        'AND NOT EXISTS (SELECT 1 FROM dqe_history x ' +
        'WHERE x.call_date = t.call_date AND x.agent_name = ?)');
      upStmt.setQueryTimeout(ORPHAN_NEON_STMT_TIMEOUT_S_);   // S2B-3
      upStmt.setString(1, toName);
      upStmt.setString(2, fromName);
      upStmt.setString(3, toName);
      upStmt.execute();
      var renamed = upStmt.getUpdateCount();
      upStmt.close();
      if (renamed < 0) renamed = 0;

      // EXACT conflict-skip count: rows STILL carrying the orphan name after
      // the rename are precisely the ones the NOT EXISTS guard skipped (a
      // (call_date, toName) row already existed). Counted inside the same
      // transaction -- no pre-count/subtraction, so it can't be skewed by a
      // concurrent insert between two statements.
      var skipStmt = conn.prepareStatement(
        'SELECT COUNT(*) FROM dqe_history WHERE agent_name = ?');
      skipStmt.setQueryTimeout(ORPHAN_NEON_STMT_TIMEOUT_S_);
      skipStmt.setString(1, fromName);
      var srs = skipStmt.executeQuery();
      var skipped = srs.next() ? srs.getInt(1) : 0;
      srs.close(); skipStmt.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(8, 'orphan-rename');   // OD-3: a count row

      conn.commit();
      Logger.log('renameAgentInNeon_: %s -> %s | renamed %s, conflict-skipped %s',
        fromName, toName, renamed, skipped);
      return { renamed: renamed, skipped: skipped };
    } catch (txErr) {
      try { conn.rollback(); } catch (rbErr) {}
      throw txErr;   // surface to the outer best-effort catch (returns null)
    }
  } catch (e) {
    Logger.log('renameAgentInNeon_ failed (best-effort): ' + (e && e.message ? e.message : e));
    return null;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

/**
 * Appends or re-activates an alias row. If `oldName` already
 * exists in the sheet, the existing row is updated (canonical /
 * active / metadata refreshed); otherwise a new row is appended.
 * Idempotent on repeat calls with the same args.
 */
function upsertAgentAlias_(oldName, canonicalName, admin, notes) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.AGENT_ALIAS_OVERRIDES);
  if (!sheet) throw new Error('Agent Alias Overrides sheet missing -- run setup().');
  const lastRow = sheet.getLastRow();
  const now = new Date();

  // Find existing row with matching oldName.
  let existingRow = -1;
  if (lastRow >= 2) {
    const values = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < values.length; i++) {
      if (String(values[i][0] || '').trim() === oldName) {
        existingRow = i + 2;   // 1-indexed sheet row
        break;
      }
    }
  }
  // CORE-7: oldName comes from the CDR feed (an orphan spelling), notes
  // are free text -- neutralize formula-leading values. The apostrophe is
  // a Sheets text marker, not content, so loadRosterCanonicalNames_ reads
  // the original string back and alias matching is unaffected.
  const rowValues = [
    sheetSafeCell_(oldName), sheetSafeCell_(canonicalName), 'TRUE',
    admin, now, sheetSafeCell_(notes || ''),
  ];
  if (existingRow > 0) {
    sheet.getRange(existingRow, 1, 1, rowValues.length).setValues([rowValues]);
  } else {
    sheet.appendRow(rowValues);
  }
}

function deactivateAgentAlias_(oldName) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.AGENT_ALIAS_OVERRIDES);
  if (!sheet) return 0;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  const range = sheet.getRange(2, 1, lastRow - 1, AGENT_ALIAS_OVERRIDES_HEADERS.length);
  const values = range.getValues();
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0] || '').trim() === oldName) {
      // R8-3 (CORE-7 completion): write ONLY the Active cell. The old
      // whole-block getValues -> setValues round-trip re-armed neutralized
      // formula cells: sheetSafeCell_'s leading apostrophe is FORMATTING,
      // not content, so getValues returns the bare "=..." string and
      // setValues re-interprets it as a LIVE formula -- for every
      // formula-leading cell anywhere in the block, not just this row.
      sheet.getRange(2 + i, 3).setValue('FALSE');
      count++;
    }
  }
  return count;
}

/**
 * Pre-flight (F1/F2): every public write callable asserts the Orphan
 * Fix Log sheet exists BEFORE it mutates anything, so a missing audit
 * sheet (e.g. setup() not re-run after a fresh pull) can never produce
 * an un-audited DQE Agent-column rewrite. Audit logging on a
 * data-mutation path is a hard requirement (INV-01), not best-effort
 * telemetry -- so this throws rather than silently no-opping.
 */
function assertOrphanFixLogExists_() {
  const ss = openSpreadsheet_();
  if (!ss.getSheetByName(SHEETS.ORPHAN_FIX_LOG)) {
    throw new Error(
      'Orphan Fix Log sheet missing -- run setup() before applying fixes. '
      + 'The audit trail is required for every orphan-fix write.');
  }
}

function appendOrphanFixLog_(rec) {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.ORPHAN_FIX_LOG);
  // Hard-fail (not silent) if the audit sheet vanished after the
  // pre-flight: an audit row is mandatory on every write path (INV-01).
  if (!sheet) {
    throw new Error('Orphan Fix Log sheet missing -- run setup(). Audit row not written.');
  }
  // CORE-7: fromName originates in the external CDR feed and notes are
  // admin free text -- neutralize formula-leading values so the audit log
  // can never carry an executing cell (admin/action are code-controlled).
  sheet.appendRow([
    new Date(),
    rec.admin    || '',
    rec.action   || '',
    sheetSafeCell_(rec.fromName || ''),
    sheetSafeCell_(rec.toName   || ''),
    rec.affected == null ? '' : rec.affected,
    sheetSafeCell_(rec.notes    || ''),
  ]);
}

// -- Validators ---------------------------------------------------

/**
 * Common defenses on every name input to a public callable:
 *  - String, trimmed.
 *  - Non-empty.
 *  - Length <= ORPHAN_FIX_MAX_NAME_LENGTH.
 *  - Not a queue-sentinel pattern (`A_Q_*` or `Backup CSR`).
 * Throws an Error with a user-facing message on rejection.
 */
function sanitizeAgentName_(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) throw new Error('Agent name is required.');
  if (s.length > ORPHAN_FIX_MAX_NAME_LENGTH) {
    throw new Error('Agent name is too long.');
  }
  if (/^A_Q_/.test(s) || s === 'Backup CSR') {
    throw new Error('Queue-sentinel names cannot be renamed or used as a canonical name.');
  }
  return s;
}

/**
 * Verifies `name` is on at least one dept's roster. This is the
 * guard rail against "rename everything to Garbage Name" -- the
 * canonical destination must already exist as a real roster
 * entry. To rename to a brand-new agent, add them to DO NOT EDIT!
 * first.
 */
function assertOnSomeRoster_(name) {
  const rosterNames = collectAllRosterNames_();
  if (rosterNames.indexOf(name) === -1) {
    throw new Error('"' + name + '" is not on any dept roster. '
      + 'Add them to the DO NOT EDIT! sheet first, then re-try.');
  }
}

/**
 * R8-B2: the inverse guard, for the SOURCE side of an alias/rename. The
 * pipeline's aliasMap lookup runs BEFORE the exact-roster match
 * (buildDQEHistoricalData.js), so an alias whose Old Name equals a LIVE
 * roster agent's canonical name would silently reroute that agent's every
 * future daily build under someone else's name -- an ongoing
 * misattribution with no error anywhere (the agent just goes quiet in
 * every report). A fat-fingered A->B pick (instead of B->A) produces
 * exactly this. Legitimate flows are unaffected: a renamed/married
 * agent's OLD name is no longer a roster cell, and a deliberate
 * duplicate-person merge removes the duplicate's roster cell first.
 */
function assertNotOnAnyRoster_(name, label) {
  const rosterNames = collectAllRosterNames_();
  if (rosterNames.indexOf(name) !== -1) {
    throw new Error('"' + name + '" is a CURRENT roster name -- refusing to use it as '
      + (label || 'the old/source name') + '. An alias or rename whose source is a live '
      + 'roster agent would silently reroute that agent\'s future data to another name '
      + 'on every daily build. If this is a deliberate merge, remove "' + name
      + '" from the DO NOT EDIT! roster first, then re-try.');
  }
}
