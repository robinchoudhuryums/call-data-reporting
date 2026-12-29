'use strict';

// R8-D1/D2 (audit 2026-07-21): cross-file tripwires for the scan's dominant
// defect class -- a fix or contract landing in one file while its sibling
// copy / consumer keeps the old value. The cache-version-sync suite proved
// the pattern (extract the CANONICAL value from code, never hardcode both
// sides); these pins extend it to:
//   D1 -- sheet-width constants shared across projects (the REP-10 / R8-2
//         regression: NeonMirror's DQE read kept 36 cols after the schema
//         was pinned at 34 elsewhere);
//   D2 -- the UI_FLAGS registry vs its CSS implementation (the R8-A1
//         regression: a registry key whose CSS rule targeted only a caption
//         element, so the "surface" never actually hid).
// Source-regex extraction is deliberate: these are tripwires, not behavior
// tests -- the behavioral coverage lives in neon-mirror-tail / dal-cutover.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DASH = path.join(ROOT, 'apps-script', 'department-dashboard');

function read(rel, base) { return fs.readFileSync(path.join(base || ROOT, rel), 'utf8'); }

// ---- canonical values, extracted from code (never hardcoded twice) ---------

const configGs = read('Config.gs', DASH);

// The LAST DQE column is the sheet width. Sub-queue Phase 1 appended AI
// (QUEUE_SPLIT); Batch 3 appended AJ/AK (AFTER_HOURS_TTT_SEC is the last).
// Derive from the newest and fall back through the older ones -- an append
// is exactly what this pin exists to propagate.
const dqeColsM = /AFTER_HOURS_TTT_SEC:\s*(\d+)/.exec(configGs)
             || /QUEUE_SPLIT:\s*(\d+)/.exec(configGs)
             || /CSR_AVG_ABD_WAIT:\s*(\d+)/.exec(configGs);
assert.ok(dqeColsM, 'HISTORICAL_COLS last column not found in Config.gs -- update this suite');
const DQE_COLS = Number(dqeColsM[1]);   // the last DQE column = the sheet width

const qcdColsM = /VIOLATIONS:\s*(\d+)/.exec(configGs);
assert.ok(qcdColsM, 'QCD_HISTORICAL_COLS.VIOLATIONS not found in Config.gs -- update this suite');
const QCD_COLS = Number(qcdColsM[1]);

// ---- D1: cross-project sheet-width pins -------------------------------------

test('R8-D1: NeonMirror\'s deferred DQE read width matches the DQE schema (REP-10 propagated)', function () {
  const nm = read('apps-script/cdr-import/NeonMirror.js');
  // mirrorDqeForDate_'s tail read: nmReadDateRowsTail_(sheet, <width>, 1, iso)
  // Since Phase 1 the read is Math.min(<schema width>, sheet.getMaxColumns()):
  // the schema grew to 35 but a sheet that has not been widened yet is still
  // 34, and a read past getMaxColumns THROWS (the REP-10 failure NeonMirror
  // re-grew once already). Pin the CEILING, and require the min-guard so the
  // narrow-sheet case cannot regress.
  const m = /function mirrorDqeForDate_[\s\S]*?nmReadDateRowsTail_\(sheet,\s*Math\.min\((\d+),\s*sheet\.getMaxColumns\(\)\),\s*1/.exec(nm);
  assert.ok(m, 'mirrorDqeForDate_ read call not found, or it no longer clamps to '
    + 'sheet.getMaxColumns() -- an unclamped read throws on a width-trimmed sheet.');
  assert.equal(Number(m[1]), DQE_COLS,
    'DQE Historical Data is ' + DQE_COLS + ' cols (A-AK, INV-10)');
});

test('R8-D1: NeonMirror\'s deferred QCD read width matches the QCD schema', function () {
  const nm = read('apps-script/cdr-import/NeonMirror.js');
  const m = /function mirrorQcdForDate_[\s\S]*?nmReadDateRowsTail_\(sheet,\s*(\d+),\s*2/.exec(nm);
  assert.ok(m, 'mirrorQcdForDate_ read call not found -- was it renamed? Update this pin.');
  assert.equal(Number(m[1]), QCD_COLS);
});

test('R8-D1: the duplicate-row merge repair reads the DQE ROLLUP width', function () {
  const sr = read('apps-script/cdr-report/sheetRepairs.js');
  const m = /function mergeDqeDuplicateRows_[\s\S]*?getRange\(2,\s*1,\s*lastRow\s*-\s*1,\s*(\d+)\)/.exec(sr);
  assert.ok(m, 'mergeDqeDuplicateRows_ read call not found -- update this pin.');
  // 34, NOT DQE_COLS: this repair recomputes the ROLLUP columns (D..AH) from
  // the merged duplicates and has no way to merge two per-queue splits. It
  // reads the rollup width and CLEARS col AI instead, so the merged row reads
  // as "not split" rather than carrying a split that describes fewer calls
  // than the row it sits on.
  assert.equal(Number(m[1]), 34);
  // Batch 3: the clear covers AI AND the after-hours pair AJ/AK (35..37),
  // clamped to the sheet's width (a pre-widen sheet is still 34 or 35).
  assert.ok(/var extraCols = Math\.min\(37, sheet\.getMaxColumns\(\)\) - 34;\s*\n\s*if \(extraCols > 0\) sheet\.getRange\(w\.row, 35, 1, extraCols\)\.setValues/.test(sr),
    'the merge must CLEAR cols AI..AK -- a stale split (or a first-row after-hours '
    + 'pair) on a merged row is worse than none, because a reader would trust it');
});

test('R8-D1 (Batch 3): every full-width DQE reader clamps to the schema width, DERIVED from Config.gs', function () {
  // The three readers that re-derive a Neon payload from the sheet at FULL
  // width: the row-batched backfills (neonbackfill.js, two reads), the daily
  // dup-guard re-mirror (buildDQEHistoricalData.js, both INV-16 copies). Each
  // must clamp to getMaxColumns() (REP-10) and its ceiling must be the
  // schema width -- a ceiling left at 35 silently mirrors NULL for AJ/AK on
  // every row, and COALESCE then keeps the old value forever (no error).
  const nb = read('apps-script/cdr-report/neonbackfill.js');
  const nbWidths = [];
  nb.replace(/var dqeWidth = Math\.min\((\d+), sheet\.getMaxColumns\(\)\)/g, function (_, n) { nbWidths.push(Number(n)); return _; });
  assert.equal(nbWidths.length, 2, 'neonbackfill.js has two clamped DQE reads (backfillDQEHistory + the upsert) -- update this pin if that changes');
  nbWidths.forEach(function (w) { assert.equal(w, DQE_COLS, 'neonbackfill.js DQE read ceiling'); });
  ['apps-script/cdr-report/buildDQEHistoricalData.js', 'apps-script/cdr-import/buildDQEHistoricalData.js'].forEach(function (rel) {
    const m = /function remirrorExistingDqeDate_[\s\S]*?const readWidth = Math\.min\((\d+), dqeSheet\.getMaxColumns\(\)\)/.exec(read(rel));
    assert.ok(m, rel + ': remirrorExistingDqeDate_ read is no longer clamped -- update this pin');
    assert.equal(Number(m[1]), DQE_COLS, rel + ' remirror read ceiling');
  });
  // And the writer's own width IS the schema width.
  const m2 = /const DQE_WRITE_WIDTH = (\d+);/.exec(read('apps-script/cdr-report/buildDQEHistoricalData.js'));
  assert.ok(m2); assert.equal(Number(m2[1]), DQE_COLS, 'DQE_WRITE_WIDTH');
});

// ---- D2: UI_FLAGS registry <-> CSS <-> markup parity ------------------------

test('R8-D2: every UI_FLAG_SURFACES key has a CSS hide rule whose targets exist in the markup', function () {
  const keysM = /const UI_FLAG_SURFACES = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(configGs);
  assert.ok(keysM, 'UI_FLAG_SURFACES not found in Config.gs -- update this suite');
  const keys = [];
  keysM[1].replace(/'([a-z0-9-]+)':/g, function (_, k) { keys.push(k); return _; });
  assert.ok(keys.length >= 5, 'suspiciously few registry keys parsed: ' + keys.join(','));

  const styles = read('styles.html', DASH);
  const dashboard = read('dashboard.html', DASH);
  // #4 (Round-16): the client is script.html (assembler) + the script-*.html
  // fragments it includes; search the whole family, since the classes/ids the
  // flag rules target are built across the fragments.
  const script = read('script.html', DASH) + fs.readdirSync(DASH)
    .filter(function (f) { return /^script-[\w-]+\.html$/.test(f); })
    .map(function (f) { return read(f, DASH); })
    .join('\n');

  keys.forEach(function (key) {
    // (1) A CSS rule exists for the key.
    const marker = 'body[data-ui-flags~="' + key + '"]';
    assert.ok(styles.indexOf(marker) !== -1,
      'registry key "' + key + '" has NO CSS hide rule in styles.html -- the '
      + 'Health-page toggle would silently do nothing (the R8-A1 class)');

    // (2) Every selector target the key's rules name actually exists in the
    // markup (an #id in dashboard.html; a .class in the markup OR built by
    // script.html), so the rule can't be hiding a stale/renamed element
    // while the real surface keeps rendering.
    const targets = [];
    const lineRe = new RegExp('body\\[data-ui-flags~="' + key + '"\\]\\s*([#.][\\w-]+)', 'g');
    let m2;
    while ((m2 = lineRe.exec(styles)) !== null) targets.push(m2[1]);
    assert.ok(targets.length > 0,
      'no selector target parsed for "' + key + '" -- selector shape changed? Update this pin.');
    targets.forEach(function (t) {
      if (t.charAt(0) === '#') {
        const id = t.slice(1);
        assert.ok(dashboard.indexOf('id="' + id + '"') !== -1 || script.indexOf("'" + id + "'") !== -1
          || script.indexOf('"' + id + '"') !== -1,
          'UI-flag "' + key + '" targets #' + id + ' but no such id exists in the markup/client');
      } else {
        const cls = t.slice(1);
        assert.ok(dashboard.indexOf(cls) !== -1 || script.indexOf(cls) !== -1,
          'UI-flag "' + key + '" targets .' + cls + ' but the class appears nowhere in the markup/client');
      }
    });
  });
});

// ---- D3: sticky-header modals must flush their scrollport's top edge -------
//
// `top: 0` on a sticky <th> is measured from the SCROLLPORT'S PADDING BOX, so
// any `padding-top` on `.modal-panel-body` parks the pinned header that far
// down and lets rows slide through the gap above it. R11-B10 fixed this for
// the Inbound and Direct modals by moving the breathing room onto the first
// child; the Daily Call Queue Report was left out and showed the identical
// awkward strip until an owner reported it.
//
// SCOPE, honestly: this pins the OVERRIDE's internal consistency and that the
// condition making it necessary still holds. It cannot discover a NEW modal
// that needs the treatment -- the qcd table is built by script.html at
// runtime, so there is nothing static to match on. The real guard is a
// rendered-UI check, which needs a harness fixture for the all-dept report
// that does not exist yet.

test('R8-D3: every modal in the flush-header rule appears in BOTH halves', function () {
  const styles = read('apps-script/department-dashboard/styles.html');
  const pad = /([^{}]*)\{\s*padding-top:\s*0;\s*\}/g;
  let m, padSel = null, kidSel = null;
  while ((m = pad.exec(styles)) !== null) {
    if (/modal-panel-body/.test(m[1]) && !/:first-child/.test(m[1])) padSel = m[1];
  }
  const kid = /([^{}]*:first-child[^{}]*)\{\s*margin-top:\s*14px;\s*\}/g;
  while ((m = kid.exec(styles)) !== null) {
    if (/modal-panel-body/.test(m[1])) kidSel = m[1];
  }
  assert.ok(padSel, 'the padding-top:0 half of the flush-header rule is gone -- '
    + 'every sticky-header modal would regain the gap strip');
  assert.ok(kidSel, 'the first-child margin half is gone -- headers would be flush '
    + 'but the modal would lose its breathing room');

  // STRIP CSS COMMENTS FIRST. The captured "selector" text runs back to the
  // previous `}`, so it swallows the explanatory comment above the rule -- and
  // that comment names #qcd-alldept-modal in prose. Without this the guard
  // read the id out of its own documentation and passed even with the selector
  // deleted, which is exactly the bug it exists to catch. (Found by breaking
  // it: removing the selector did not fail the test.)
  // De-duped SET: the halves are compared for membership, and a greedy match
  // can pick the same id up twice.
  const ids = function (sel) {
    const bare = String(sel).replace(/\/\*[\s\S]*?\*\//g, ' ');
    return Array.from(new Set(bare.match(/#[\w-]+/g) || [])).sort();
  };
  assert.deepEqual(ids(padSel), ids(kidSel),
    'a modal listed in one half but not the other gets either the gap back or '
    + 'a body jammed against its title bar');
  assert.ok(ids(padSel).indexOf('#qcd-alldept-modal') !== -1,
    'the Daily Call Queue Report must stay in the list -- this is the modal an '
    + 'owner reported the gap on');
});

test('R8-D3: the override is still NEEDED (wide modal bodies carry top padding)', function () {
  const styles = read('apps-script/department-dashboard/styles.html');
  const m = /\.modal-panel-wide \.modal-panel-body\s*\{\s*padding:\s*(\d+)px/.exec(styles);
  assert.ok(m, '.modal-panel-wide .modal-panel-body padding rule not found -- update this pin');
  assert.ok(Number(m[1]) > 0,
    'wide modal bodies no longer have top padding, so the flush-header overrides '
    + 'are dead code -- delete them rather than leaving a rule nothing needs');
});

test('R8-D3: the sticky header the rule exists for is still sticky at top: 0', function () {
  const styles = read('apps-script/department-dashboard/styles.html');
  const m = /\.agents thead th \{([\s\S]*?)\}/.exec(styles);
  assert.ok(m, '.agents thead th rule not found -- update this pin');
  assert.match(m[1], /position:\s*sticky/);
  assert.match(m[1], /top:\s*0/,
    'the whole flush-header treatment is downstream of this being top: 0');
});

// ADT-1 (owner 2026-11-06): AC-1's page-sticky header offset belongs to the
// OUTER agent table only. A descendant selector also reached the agent panel's
// call lists (tables nested inside .agents, scrolling in their own box) and
// parked their header ~80 px down the rows; drive-agentpanel measures it.
test('ADT-1: the AC-1 sticky offset is scoped to the outer agents table, never a nested list', function () {
  const styles = read('apps-script/department-dashboard/styles.html');
  assert.match(styles, /#dept-page \.agents > thead > tr > th \{ top: var\(--dept-sticky-h, 84px\); \}/);
  assert.doesNotMatch(styles, /\.agents thead th \{ top: var\(--dept-sticky-h/,
    'a descendant selector reaches the panel lists nested inside .agents');
});

// ---- B-2: every DQE reader must be cut over to the DAL ---------------------
//
// The DAL cutover was ASSERTED complete ("ALL DQE readers are now cut over")
// while three readers still went straight to the sheet -- Alerts'
// alertRowsForDate_, Digest's computeDigestWowDriver_, OrphanFix's
// computeOrphans_. The claim is what justifies letting the sheet age, and the
// alert one turns that into silence: a present-but-trimmed sheet yields zero
// rows for yesterday, so every dept logs `no-data` and the low-answer-rate
// alerts stop firing behind a full, plausible-looking Alert Log.
//
// Doc prose could not keep that true. This can: a dashboard file that reads
// SHEETS.HISTORICAL must also reference neonFetchDqeRows_, unless it is on the
// allowlist below WITH a reason. Adding a new DQE reader now fails CI until it
// is cut over in the same commit.
const DQE_SHEET_ONLY_ALLOWED = {
  // The DAL itself: sheetFetchDqeRows_ / dqeSheetMaxDate_ ARE the sheet arm,
  // and the source-independent max-date probe must never read Neon (it exists
  // to compare the two).
  'NeonRead.gs': 'the DAL / the sheet arm it dispatches to',
  // Editor-run diagnostics that deliberately inspect the SHEET's cells --
  // dumpCell / diagnoseTimes exist to show what the spreadsheet holds and
  // how it coerces, which is meaningless against Neon.
  'Diagnostics.gs': 'sheet-cell diagnostics; reading Neon would defeat their purpose',
  // Admin-gated live-wiring probe: opens the sheet BY LITERAL to report
  // whether it exists/has rows -- a reachability check, not a data read;
  // its DQE data probes go through the DAL separately.
  // CLR-3: the lookup compares Neon's per-call dates with the days the IMPORT
  // wrote; read from Neon, a Neon that stopped receiving days would be compared
  // with itself. A trimmed sheet only narrows what it can claim.
  'CallerLookup.gs': 'date column only: which days the import wrote, to compare Neon against',
  'SmokeCheck.gs': 'live-wiring probe of the sheet itself; the data reads are DAL-routed',
  // F30 (cycle 261): the Health page sizes the DQE sheet's GRID (getMaxRows x
  // getMaxColumns) to forecast the repair-backup workbook -- metadata only,
  // no cell is read, and the grid is a property of the sheet, not of Neon.
  'SystemHealth.gs': 'grid-size metadata for the repair-backup forecast, and the rule register\'s date-column read (BRS-9: which dates the SHEET holds, to compare with the Build Ledger -- a sheet-vs-ledger question by nature)',
};

// S4 (broad-scan 2026-08-27): detect a DQE reader by the OPEN CALL too, by
// literal or constant -- the F11 QCD twin below was hardened exactly this way
// after two readers were found reaching for the sheet by STRING LITERAL,
// which the SHEETS.HISTORICAL mention-check cannot see.
const DQE_SHEET_OPEN_RE =
  /getSheetByName\(\s*(?:['"]DQE Historical Data['"]|SHEETS\.HISTORICAL)\s*\)/;

test('B-2: no dashboard file reads the DQE sheet without a Neon path', function () {
  const files = fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); });
  const uncut = [];
  files.forEach(function (f) {
    const src = read(f, DASH);
    if (src.indexOf('SHEETS.HISTORICAL') === -1
      && !DQE_SHEET_OPEN_RE.test(src)) return;                // not a DQE reader (S4: literal opens count)
    if (DQE_SHEET_ONLY_ALLOWED[f]) return;                    // documented exemption
    if (src.indexOf('neonFetchDqeRows_') !== -1) return;      // cut over
    uncut.push(f);
  });
  assert.deepEqual(uncut, [],
    'these files read DQE Historical Data with no Neon path, so they go blind the '
    + 'day DQE_READ_SOURCE=neon and the sheet is trimmed: ' + uncut.join(', ')
    + '. Cut them over via neonFetchDqeRows_ + neonDqeRowsUsable_ (see '
    + 'alertRowsForDate_), or add an entry to DQE_SHEET_ONLY_ALLOWED with a reason.');
});

// ---- #81: exception days reach every DQE reader and every queue read -------
//
// Owner 2026-10-22: exception days (an outage) leave EVERY windowed figure.
// The exclusion step sits beside the queue-split step at each DQE reader, so
// the C2 question "what enforces this?" is answered here: a dashboard file that
// calls applyQueueSplitToRows_ must call applyExceptionDays_ at least as often
// (queueSplitNarrowedCopy_ applies it itself), unless it is listed WITH a reason.
function stripJsComments_(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
}
const EXCEPTION_DAYS_RAW_ALLOWED = {
  // A single day's factual call-by-call drill: on an exception day it shows
  // what happened (the day is not "judged" here, and an empty page would hide it).
  'AgentDay.gs': 'single-day factual drill, not a windowed figure',
  // Editor-run diagnostics exist to show what the data holds.
  'Diagnostics.gs': 'diagnostics see what happened',
};
// And an UNFILTERED queue read is a decision: these files may pass { raw: true }.
const QCD_RAW_ALLOWED = {
  'Data.gs': 'computeDeptQcdSnapshot_ reads the excluded days back out, to draw them striped',
  'DqeSilenceWatch.gs': 'a watchdog sees what happened',
  'Diagnostics.gs': 'diagnostics see what happened',
  'InboundReport.gs': 'the per-call reports are exception days\' phase 2; its comparison stays on their basis',
};

test('#81: every DQE reader applies the exception-day step beside the queue split', function () {
  const files = fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); });
  const count = function (src, re) { return (stripJsComments_(src).match(re) || []).length; };
  const missing = [];
  files.forEach(function (f) {
    const src = read(f, DASH);
    const split = count(src, /(?<!function )applyQueueSplitToRows_\(/g);
    if (!split || EXCEPTION_DAYS_RAW_ALLOWED[f]) return;
    const exc = count(src, /(?<!function )applyExceptionDays_\(/g);
    if (exc < split) missing.push(f + ' (' + split + ' split, ' + exc + ' exception)');
  });
  assert.deepEqual(missing, [], 'these DQE readers narrow rows without leaving exception days out -- the outage '
    + 'day would count in their figures: ' + missing.join(', ')
    + '. Call applyExceptionDays_ beside applyQueueSplitToRows_, or list the file in EXCEPTION_DAYS_RAW_ALLOWED.');
  const raw = [];
  files.forEach(function (f) {
    if (/readQcdGrid_\([^)]*raw:\s*true/.test(stripJsComments_(read(f, DASH))) && !QCD_RAW_ALLOWED[f]) raw.push(f);
  });
  assert.deepEqual(raw, [], 'unlisted unfiltered QCD reads (exception days would count): ' + raw.join(', '));
});

// F9 (cycle 261): the sweep above is keyed on applyQueueSplitToRows_ callers,
// and it is FILE-level -- so a reader in a file that applies the step elsewhere
// (Util.gs::computeActiveAgentsInRange_, the IR / Insights agent picker) left
// exception days in and listed an agent active only on the outage day. This
// one is FUNCTION-level and keyed on the DQE row reads themselves: every
// top-level function that reads DQE rows (the DAL primitives or the span read)
// applies the step in that same function, or is listed here WITH its reason.
const EXCEPTION_DAYS_FN_ALLOWED = {
  'AgentDay.gs::agentDayFetchDalRows_': 'single-day factual drill, not a windowed figure',
  'AgentHome.gs::ahFetchDalRows_': 'fetch helper -- getAgentHome / getAgentHistory apply the step on what it returns',
  'Alerts.gs::alertRowsForRange_': 'fetch helper -- the alert runners skip an exception day per department (exceptionDayFor_)',
  'CompanyOverview.gs::probeOverviewChartDates': 'editor-run probe: shows what the data holds',
  'Data.gs::qsMappingLive_': 'QSV-1: reads queue NAMES only, to tell a quiet window from a mapping fault -- a name on an outage day is still a name; no figure comes from it',
  'Diagnostics.gs::probeBriefThresholds': 'editor-run probe: shows what the data holds',
  'Digest.gs::digestDayLanded_': 'EGC-3: asks only whether the day has rows at all -- an outage day that landed has landed; no figure comes from it',
  'DqeSilenceWatch.gs::dqeSilenceReadDay_': 'a watchdog sees what happened',
  'NeonRead.gs::sheetFetchDqeRowsUncached_': 'the DAL primitive itself -- every caller applies the step',
  'NeonRead.gs::compareDqeSources_': 'the parity gate compares the two sources row for row',
  'NeonRead.gs::compareDqeBeforeAfter_': 'FO-261-15 editor-run backfill report: compares the stored figures as they are, every day',
  'OrphanFix.gs::computeOrphans_': 'an unmatched name is an orphan on any day, outage or not',
  'SystemHealth.gs::healthUnmappedQueueRow_': 'G5 detector: a queue mapped to no department is unmapped on an outage day too',
};

test('#81 / F9: every function that reads DQE rows applies the exception-day step (or is listed)', function () {
  const files = fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); });
  const missing = [], seen = {};
  files.forEach(function (f) {
    const src = stripJsComments_(read(f, DASH));
    const re = /^function\s+([\w$]+)\s*\(/gm;
    const starts = [];
    let m;
    while ((m = re.exec(src))) starts.push({ at: m.index, name: m[1] });
    starts.forEach(function (st, k) {
      const body = src.slice(st.at, k + 1 < starts.length ? starts[k + 1].at : src.length);
      if (!/(?<!function )(neonFetchDqeRows_|sheetFetchDqeRows_|dqeWindowRowSpan_)\(/.test(body)) return;
      const key = f + '::' + st.name;
      seen[key] = true;
      if (EXCEPTION_DAYS_FN_ALLOWED[key]) return;
      if (!/(applyExceptionDays_|exceptionDayFor_|queueSplitNarrowedCopy_)\(/.test(body)) missing.push(key);
    });
  });
  assert.deepEqual(missing, [], 'these functions read DQE rows without leaving exception days out: '
    + missing.join(', ') + '. Call applyExceptionDays_ on the rows, or list the function in '
    + 'EXCEPTION_DAYS_FN_ALLOWED with a reason.');
  const stale = Object.keys(EXCEPTION_DAYS_FN_ALLOWED).filter(function (k) { return !seen[k]; });
  assert.deepEqual(stale, [], 'EXCEPTION_DAYS_FN_ALLOWED lists functions that no longer read DQE rows: ' + stale.join(', '));
});

// F13 (cycle 261): cdr-import cannot read the dashboard's Config, so TR-0 /
// XB-0 carry a copy of the seed sub-queue edges. It must equal
// OVERVIEW_PARENT_OF, or the diagnostic and the dashboard page fold
// departments differently (a CSR agent trying two Spanish reps is a case in
// one and not the other). transfer-retries.test.js drives both REAL lookups.
test('F13: cdr-import\'s TF_SEED_PARENT_OF_ equals the dashboard\'s OVERVIEW_PARENT_OF', function () {
  const lit = function (src, name) {
    const m = new RegExp(name + '\\s*=\\s*(?:Object\\.freeze\\()?\\{([\\s\\S]*?)\\}').exec(src);
    assert.ok(m, name + ' not found');
    const out = {};
    m[1].replace(/'([^']+)'\s*:\s*'([^']+)'/g, function (x, k, v) { out[k] = v; return x; });
    return out;
  };
  const dash = lit(read('CompanyOverview.gs', DASH), 'const OVERVIEW_PARENT_OF');
  const imp = lit(read('apps-script/cdr-import/transferFilter.js'), 'var TF_SEED_PARENT_OF_');
  assert.ok(Object.keys(dash).length >= 3, 'the dashboard map parsed: ' + JSON.stringify(dash));
  assert.deepEqual(imp, dash);
});

// F30 (cycle 261): the Health page's repair-backup forecast multiplies DQE's
// grid by the number of snapshots cdr-report keeps; that count lives in
// cdr-report, so the dashboard's copy must equal it.
test('F30: HEALTH_HR_BACKUP_KEEP_ equals cdr-report\'s HR_BACKUP_KEEP_', function () {
  const dash = /var HEALTH_HR_BACKUP_KEEP_\s*=\s*(\d+);/.exec(read('SystemHealth.gs', DASH));
  const rep = /var HR_BACKUP_KEEP_\s*=\s*(\d+);/.exec(read('apps-script/cdr-report/sheetRepairs.js'));
  assert.ok(dash && rep, 'both constants present');
  assert.equal(dash[1], rep[1]);
});

// ---- S2-2: force-path loss guards track the dashboard-read set -------------
//
// guardForceRebuildLoss_'s exemption list is keyed on "is this sheet
// dashboard-read", and that property CHANGES: R10-5 made CSR Transfer
// dashboard-read (Data.gs::computeCsrTransferRange_ -> the My Department
// team-strip Transfer % tile) and nobody revisited the guard, so a force
// re-import producing zero CSR rows deleted that date's history with no
// failure row and no email. Pin both guarded steps so a future edit that drops
// one has to argue with a test.
test('S2-2: processIntegratedHistory guards the force path for QCD and CSR', function () {
  const src = read('apps-script/cdr-import/autoImport.js');
  ['processIntegratedHistory:QCD', 'processIntegratedHistory:CSR'].forEach(function (step) {
    const re = new RegExp('guardForceRebuildLoss_\\(targetSS,\\s*[\'"]'
      + step.replace(/[:]/g, '[:]') + '[\'"]');
    assert.match(src, re,
      step + ' has no guardForceRebuildLoss_ call -- a force rebuild that '
      + 'produces 0 rows would silently delete that date (the sheet is '
      + 'dashboard-read, so the loss reaches a tile).');
  });
});

test('S2-2: CSR Transfer really is dashboard-read (the reason it is guarded)', function () {
  // If this ever stops being true the guard above is merely harmless rather
  // than required -- but the far likelier failure is the reverse, so assert the
  // premise rather than trusting the comment that states it.
  const dataGs = read('Data.gs', DASH);
  assert.match(dataGs, /CSR Transfer Historical Data/,
    'Data.gs no longer reads CSR Transfer Historical Data -- re-check whether '
    + 'the S2-2 force-path guard is still warranted before removing it.');
});

// ── F-7: the userJson script-tag escape (Code.gs -> dashboard.html) ─────────
//
// `<?!= ?>` does NOT HTML-escape, and JSON.stringify does not escape the
// literal end-of-script-tag pattern inside string values -- a crafted agent /
// dept / config string containing "</script>" would CLOSE the inline <script>
// block and inject markup. The documented defense (CLAUDE.md's scriptlet
// gotcha) is server-side: every tmpl.*Json assignment replaces '<' with
// < BEFORE it reaches the template. That rule had no pin; this one is
// GENERIC on purpose -- a future tmpl.<new>Json injection missing the escape
// fails here without anyone updating a list.
test('F-7: every tmpl.*Json assignment in Code.gs carries the \\u003c escape', function () {
  const codeGs = read('Code.gs', DASH);
  const assigns = codeGs.match(/tmpl\.\w+Json\s*=[^;]+;/g) || [];
  assert.ok(assigns.length >= 6,
    'expected the known tmpl.*Json assignments; found ' + assigns.length
    + ' -- if renderDashboard_ was refactored, re-point this pin');
  const unescaped = assigns.filter(function (a) {
    return a.indexOf("replace(/</g, '\\\\u003c')") === -1;
  });
  assert.deepEqual(unescaped, [],
    'tmpl.*Json assignment(s) WITHOUT the \\u003c escape -- a string value '
    + 'containing an end-of-script tag would break out of the inline script '
    + 'block (see the CLAUDE.md scriptlet gotcha)');
});

// R22 (owner: abandon standard 5% -> 4%): the display standard lives in TWO
// copies -- Config.gs::ABANDON_STANDARD_PCT (server renderers: QueueReportEmail,
// InboundReport) and script-1-core.html::ABANDON_STANDARD_ (every client tint /
// legend / chart baseline) -- plus the PIPELINE's violation gate
// (cdr-import autoImport.js::QCD_VIOLATION_ABANDON_RATE, a 0..1 rate). A drift
// between them makes tints disagree with the violation counts they sit beside.
test('R22: the abandon standard is identical across server, client, and the pipeline gate', function () {
  const cfg = /const ABANDON_STANDARD_PCT = (\d+(?:\.\d+)?);/.exec(read('Config.gs', DASH));
  assert.ok(cfg, 'Config.gs::ABANDON_STANDARD_PCT missing');
  const core = /var ABANDON_STANDARD_ = (\d+(?:\.\d+)?);/.exec(read('script-1-core.html', DASH));
  assert.ok(core, 'script-1-core.html::ABANDON_STANDARD_ missing');
  const pipe = /const QCD_VIOLATION_ABANDON_RATE = (0\.\d+);/.exec(
    read('apps-script/cdr-import/autoImport.js'));
  assert.ok(pipe, 'autoImport.js::QCD_VIOLATION_ABANDON_RATE missing');
  assert.equal(Number(core[1]), Number(cfg[1]), 'client copy != server copy');
  assert.equal(Number(pipe[1]) * 100, Number(cfg[1]),
    'pipeline violation gate != the display standard');
});

// R23 (owner: answer target 92 -> 80, CSR stays 92): the injection-failure
// FALLBACK literals must match the Config.gs seeds -- a client running with a
// failed __ANSWER_TARGETS__/__STANDARDS__ injection (or the agent app with a
// failed __ANSWER_STD__) silently judges against its fallback, so a drifted
// fallback shows different colors than every healthy session.
test('R23: the answer-target seed matches the client + agent-app fallback literals', function () {
  const cfg = /const ANSWER_TARGET_DEFAULT = (\d+(?:\.\d+)?);/.exec(read('Config.gs', DASH));
  assert.ok(cfg, 'Config.gs::ANSWER_TARGET_DEFAULT missing');
  const nav = /return \(isFinite\(g\) && g > 0\) \? g : (\d+);/.exec(read('script-4-nav.html', DASH));
  assert.ok(nav, 'script-4-nav.html::answerTarget_ fallback missing');
  assert.equal(Number(nav[1]), Number(cfg[1]), 'answerTarget_ fallback != seed');
  const agent = /Number\(ANSWER_STD_OBJ_\.target\) : (\d+);/.exec(read('agentApp.html', DASH));
  assert.ok(agent, 'agentApp.html answer-standard fallback missing');
  assert.equal(Number(agent[1]), Number(cfg[1]), 'agent-app fallback != seed');
  const band = /const ANSWER_AMBER_BAND_DEFAULT = (\d+(?:\.\d+)?);/.exec(read('Config.gs', DASH));
  assert.ok(band, 'Config.gs::ANSWER_AMBER_BAND_DEFAULT missing');
  const agentBand = /Number\(ANSWER_STD_OBJ_\.band\) : (\d+);/.exec(read('agentApp.html', DASH));
  assert.ok(agentBand, 'agent-app band fallback missing');
  assert.equal(Number(agentBand[1]), Number(band[1]), 'agent-app band fallback != seed');
});

// R20 row-40 (broad-scan F1/F2): the Extraction Sidebar mirrors the pipeline's
// QCD row rules BY HAND, and that mirror had already drifted. The R20 owner
// ruling moved row 40 (A_Q_Spanish per QCDR Output A40) off its ">0s" abandon
// holdout onto the >1min rule every other queue uses; the fix landed in
// autoImport.js only, so the sidebar went on listing rows the pipeline no
// longer counts -- i.e. the tool an operator reaches for WHEN THEY ALREADY
// SUSPECT the numbers told them the pipeline was under-counting.
//
// check-duplicated-files.sh now guards the two shared time-decode helpers, but
// the ROW RULES are structurally different code in the two files and cannot be
// diffed. This pin instead extracts every abandon-wait threshold token from
// each file's row-40 block and asserts the two agree -- narrow, but aimed
// exactly at the drift that actually happened.
function q40Block_(src, startMarker, label) {
  const i = src.indexOf(startMarker);
  assert.ok(i !== -1, label + ': row-40 block marker "' + startMarker
    + '" not found -- the block moved or was renamed; update this suite.');
  // Brace-match from the marker's opening `{` to its close.
  let depth = 0, started = false, end = -1;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') { depth++; started = true; }
    else if (src[j] === '}') { depth--; if (started && depth === 0) { end = j; break; } }
  }
  assert.ok(end !== -1, label + ': row-40 block never closes -- update this suite.');
  return src.slice(i, end + 1);
}

// Every `abandoned === "abandoned" && waitDec > <token>` in a block. The col-7
// `abandoned !== "abandoned" && waitDec >= 0` clauses do not match (different
// operator on both halves), which is correct -- they are not abandon rules.
function abandonWaitTokens_(block) {
  const out = new Set();
  const re = /abandoned === "abandoned" && waitDec > ([A-Za-z0-9_]+)/g;
  let m;
  while ((m = re.exec(block)) !== null) out.add(m[1]);
  return out;
}

test('R20 row-40: the Extraction Sidebar and the pipeline use the SAME abandon threshold', function () {
  const pipeBlock = q40Block_(
    read('apps-script/cdr-import/autoImport.js'),
    'if (queueName === q40_name) {', 'autoImport.js');
  const sideBlock = q40Block_(
    read('apps-script/cdr-report/dataFilters.js'),
    'if (targetRow === 40 && is630to1500 && queueName === q40_name) {', 'dataFilters.js');

  const pipeTokens = abandonWaitTokens_(pipeBlock);
  const sideTokens = abandonWaitTokens_(sideBlock);

  assert.ok(pipeTokens.size > 0, 'no abandon-wait rule found in autoImport row-40 block');
  assert.ok(sideTokens.size > 0, 'no abandon-wait rule found in dataFilters row-40 block');

  // R20: ONE threshold on each side, and the same one. A second token on
  // either side means a partial edit (exactly how this drifted the first time).
  assert.deepEqual([...pipeTokens].sort(), ['time1Min'],
    'autoImport row-40 abandon rules should all use time1Min (R20 owner ruling)');
  assert.deepEqual([...sideTokens].sort(), ['time1Min'],
    'dataFilters (Extraction Sidebar) row-40 abandon rules drifted from the '
    + 'pipeline: the sidebar would list rows the pipeline does not count, so a '
    + 'reconciliation reads as "the pipeline is under-counting". Mirror the '
    + 'autoImport q40_name block.');
});

// ---- F11: the B-2 tripwire, in the QCD dimension ---------------------------
//
// B-2 (elsewhere in this suite) pins that no dashboard file reads the DQE
// sheet without a Neon path -- the lesson being that an uncut reader is
// INVISIBLE until the sheet ages out from under it, and the Alerts reader
// silently stopped every low-answer-rate alert the day that happened.
//
// QCD has the same shape: QCD_READ_SOURCE + a parity gate + a documented
// cutover (Operator State #30), and readers that reach the sheet directly.
// It had no tripwire, and two readers were found reaching for the sheet by
// STRING LITERAL (not the SHEETS.* constant), so even a constant-based check
// would have missed them.
//
// Detection is the OPEN CALL (getSheetByName), not a mention of the sheet's
// name: half a dozen files discuss "QCD Historical Data" in prose while
// reading it through the source-aware readQcdGrid_, and a prose-matching
// tripwire flags those forever and gets muted.
//
// Each entry below is a DECISION someone made and has to defend, not a
// blanket exemption -- that is the whole value of the list.
const QCD_SHEET_ONLY_ALLOWED = {
  // The QCD DAL itself: readQcdSheetData_ / readQcdGrid_ ARE the sheet arm
  // that getQcdReadSource_ dispatches to, and the parity gate must be able to
  // read both sides.
  'QCDReport.gs': 'the QCD DAL / the sheet arm it dispatches to',
  // DELIBERATE (see queueReportQcdLatestIso_'s docstring): this answers "did
  // the import finish?", not "what data exists?", and the sheet is what the
  // import writes. CONSEQUENCE, undocumented until F11: the QCD sheet cannot
  // be retired while this reads it, or the Daily Call Queue Report trigger
  // silently stops sending with no failure anywhere.
  'QueueReportEmail.gs': 'import-finished signal is deliberately the sheet '
    + '(queueReportQcdLatestIso_) -- NOTE: this BLOCKS retiring the QCD sheet',
  // Admin queue DISCOVERY for the Dept Config modal, not a metric read. It
  // goes blind against a trimmed sheet, so its consumer (saveDeptConfig) now
  // fails OPEN on an empty universe with a warning instead of rejecting every
  // queue name as unknown (F11).
  'DeptConfig.gs': 'admin queue discovery; saveDeptConfig fails open when the scan is empty',
};

// Any getSheetByName pointing at QCD Historical Data, by literal or constant.
const QCD_SHEET_OPEN_RE =
  /getSheetByName\(\s*(?:['"]QCD Historical Data['"]|SHEETS\.QCD[A-Z_]*)\s*\)/;

test('F11: no dashboard file OPENS the QCD sheet without a Neon path or a recorded reason', function () {
  const files = fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); });
  const uncut = [];
  files.forEach(function (f) {
    const src = read(f, DASH);
    if (!QCD_SHEET_OPEN_RE.test(src)) return;                 // not a QCD sheet reader
    if (QCD_SHEET_ONLY_ALLOWED[f]) return;                    // documented exemption
    if (src.indexOf('getQcdReadSource_') !== -1) return;      // source-aware
    uncut.push(f);
  });
  assert.deepEqual(uncut, [],
    'these files open QCD Historical Data with no Neon path, so they go blind the '
    + 'day QCD_READ_SOURCE=neon and the sheet is trimmed: ' + uncut.join(', ')
    + '. Route the read through getQcdReadSource_, or add an entry to '
    + 'QCD_SHEET_ONLY_ALLOWED with a reason AND its consequence.');
});

// The allowlist is only worth having if it stays honest: an entry for a file
// that no longer opens the sheet is stale documentation that will mislead the
// next reader into thinking a blind spot exists where it does not.
test('F11: every QCD_SHEET_ONLY_ALLOWED entry still describes a real sheet reader', function () {
  Object.keys(QCD_SHEET_ONLY_ALLOWED).forEach(function (f) {
    const p = path.join(DASH, f);
    assert.ok(fs.existsSync(p), 'QCD_SHEET_ONLY_ALLOWED names a missing file: ' + f);
    assert.ok(QCD_SHEET_OPEN_RE.test(read(f, DASH)),
      f + ' is exempted from the QCD sheet tripwire but no longer opens the sheet '
      + '-- drop the entry.');
  });
});

// ── JDBC connection properties: Apps Script REJECTS timeout params ─────────
// This pin is INVERTED from what it originally asserted, and the inversion is
// the finding. Adding `?connectTimeout=..&socketTimeout=..&loginTimeout=..` to
// the Neon JDBC URLs was meant to stop a hanging connect from burning the
// 6-min execution ceiling. Apps Script's JDBC service does not accept those
// properties -- it throws "The following connection properties are
// unsupported: connectTimeout,socketTimeout,loginTimeout" -- so instead of
// bounding the hang it made EVERY Neon connection fail instantly, in all three
// projects, until it was caught in production the next day.
//
// The unit suite could not have caught it: the shim's Jdbc mock accepts any
// URL, and the real validation lives in Google's runtime. What a test CAN do
// is stop the same idea being re-applied, so this asserts the params are
// ABSENT and says why. Bound STATEMENTS with stmt.setQueryTimeout(seconds)
// (which getReachableNeonConn_'s probe already does) -- that the platform
// supports; there is no supported connect-level timeout.
test('no Neon JDBC URL carries connect/socket/login timeout properties', function () {
  const JDBC_FILES = [
    'apps-script/department-dashboard/NeonRead.gs',
    'apps-script/cdr-report/neonWrite.js',
    'apps-script/cdr-import/neonWrite.js',
    'apps-script/cdr-report/dbHistorical.js',
    'apps-script/cdr-report/neonbackfill.js',
    // (OrphanFix.gs left this list in Batch 8: S2B-3 routes its rename
    // through NeonRead.gs's getDashboardNeonConn_.)
  ];
  JDBC_FILES.forEach(function (rel) {
    const src = read(rel);
    assert.ok(/jdbc:postgresql/.test(src), rel + ' no longer builds a JDBC URL -- drop it from this pin.');
    assert.ok(!/connectTimeout|socketTimeout|loginTimeout/.test(src.replace(/\/\/[^\n]*/g, '')),
      rel + ' puts a timeout property on the Neon JDBC URL. Apps Script REJECTS '
      + 'these and the connection fails outright -- this exact change took every '
      + 'Neon read and write down across all three projects. Use '
      + 'stmt.setQueryTimeout(seconds) on statements instead.');
  });
  // Completeness: no OTHER file opens a JDBC connection unlisted here.
  const globSync = function (dir) {
    let out = [];
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out = out.concat(globSync(p));
      else if (/\.(gs|js)$/.test(e.name)) out.push(p);
    });
    return out;
  };
  const listed = JDBC_FILES.map(function (rel) { return path.join(ROOT, rel); });
  globSync(path.join(ROOT, 'apps-script')).forEach(function (p) {
    const src = fs.readFileSync(p, 'utf8');
    if (/Jdbc\.getConnection/.test(src) && listed.indexOf(p) === -1) {
      assert.fail(p + ' calls Jdbc.getConnection but is not in this pin list -- add it.');
    }
  });
});

// ── FO-1: ONE client-side reader of __COMPANY_HOLIDAYS__ ────────────────────
// The holiday-range test had four inline copies across client fragments and
// they had already drifted (script-6-ir guarded malformed range entries; the
// others did not). They now share isCompanyHolidayIso_ in script-1-core. A
// fifth copy would re-open the same drift, and no behavioral test can see it
// (each copy renders fine -- it is only WRONG on a holiday), so pin it here.
test('FO-1: only the shared helper reads __COMPANY_HOLIDAYS__ on the client', function () {
  const FRAGMENTS = fs.readdirSync(DASH).filter(function (f) { return /^script-\d+-.*\.html$/.test(f); });
  // Match a real property ACCESS (window./globalThis./self.), not the prose
  // mentions the fragments legitimately keep in their comments.
  const readers = FRAGMENTS.filter(function (f) {
    return /\.\s*__COMPANY_HOLIDAYS__/.test(read(f, DASH));
  });
  assert.deepEqual(readers, ['script-1-core.html'],
    'the company-holiday global must be read ONLY by isCompanyHolidayIso_ in '
    + 'script-1-core.html -- a per-fragment copy of the range loop is how the '
    + 'four originals drifted. Call the shared helper instead. Found: '
    + readers.join(', '));
  const core = read('script-1-core.html', DASH);
  assert.ok(/function isCompanyHolidayIso_/.test(core), 'the shared helper is gone');
  assert.ok(/r && r\.from && r\.to/.test(core),
    'the shared helper must keep the malformed-entry guard it inherited from '
    + 'the most defensive of the copies it replaced');
});

// ---- S1 (broad-scan 2026-08-27): the INV-06 work window's FOUR copies ------
//
// The pipeline's numeric seconds (DQE_WINDOW_START/END) are the SOURCE OF
// TRUTH. Three mirrors restate the same 6:30 AM-3:00 PM PST window, and
// CLAUDE.md calls keeping them equal a "sync obligation":
//   - DASHBOARD_WORK_WINDOW   (Config.gs)  the display strings, BOTH zones
//   - INBOUND_WORK_WINDOW_PST (Config.gs)  the SQL query strings
//   - DQE_DD_WINDOW_START/END (DQEdrilldown.js)  the drill's own re-implementation
// Every mirror is derived from the pipeline numbers here, never hardcoded
// twice, so moving the window forces every copy to move with it.
const pipelineWindow_ = function () {
  const build = read('apps-script/cdr-import/buildDQEHistoricalData.js');
  const startExpr = /const DQE_WINDOW_START = ([^;]+);/.exec(build);
  const endExpr   = /const DQE_WINDOW_END\s*=\s*([^;]+);/.exec(build);
  const shiftExpr = /const DQE_PST_TO_CST\s*=\s*([^;]+);/.exec(build);
  const afterExpr = /const DQE_AFTER_HOURS_END\s*=\s*([^;]+);/.exec(build);
  assert.ok(startExpr && endExpr, 'DQE_WINDOW_START/END not found -- update this pin');
  assert.ok(shiftExpr, 'DQE_PST_TO_CST not found -- update this pin');
  assert.ok(afterExpr, 'DQE_AFTER_HOURS_END not found (Batch 3) -- update this pin');
  return {
    start: windowSecs_(startExpr[1], 'DQE_WINDOW_START'),
    end:   windowSecs_(endExpr[1],   'DQE_WINDOW_END'),
    toCst: windowSecs_(shiftExpr[1], 'DQE_PST_TO_CST'),
    afterEnd: windowSecs_(afterExpr[1], 'DQE_AFTER_HOURS_END'),
  };
};

// The RHS of each window constant is plain arithmetic ((6 * 60 + 30) * 60), so
// evaluate it rather than re-deriving the number here. Guarded: if a constant
// ever becomes an expression referencing something else, this says WHICH one
// and why it could not be read, instead of a bare ReferenceError from Function.
const windowSecs_ = function (expr, name) {
  let v;
  try { v = Function('return (' + expr + ');')(); }
  catch (e) {
    assert.fail(name + ' is no longer plain arithmetic (' + expr.trim() + ') -- '
      + 'this pin evaluates the RHS to compare copies. Rework the pin. ' + e.message);
  }
  assert.ok(Number.isFinite(v),
    name + ' did not evaluate to a number (' + expr.trim() + ') -- rework this pin');
  return v;
};

test('S1/INV-06: the work-window copies agree (pipeline seconds, dashboard display in BOTH zones, inbound strings)', function () {
  const pipe = pipelineWindow_();
  const pipeStart = pipe.start;
  const pipeEnd   = pipe.end;

  const inbStart = /start:\s*'(\d{2}):(\d{2}):(\d{2})'/.exec(configGs);
  const inbEnd   = /end:\s*'(\d{2}):(\d{2}):(\d{2})'/.exec(configGs);
  assert.ok(inbStart && inbEnd, 'INBOUND_WORK_WINDOW_PST not found -- update this pin');
  const hmsSecs = function (m) { return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]); };
  assert.equal(hmsSecs(inbStart), pipeStart, 'inbound window START drifted from the pipeline');
  assert.equal(hmsSecs(inbEnd),   pipeEnd,   'inbound window END drifted from the pipeline');

  const disp = /pst:\s*'(\d{1,2}):(\d{2}) (AM|PM) [^']*?(\d{1,2}):(\d{2}) (PM|AM) PST'/.exec(configGs);
  assert.ok(disp, 'DASHBOARD_WORK_WINDOW.pst not found / reshaped -- update this pin');
  const ampmSecs = function (h, m, ap) {
    let hh = (+h) % 12; if (ap === 'PM') hh += 12;
    return hh * 3600 + (+m) * 60;
  };
  assert.equal(ampmSecs(disp[1], disp[2], disp[3]), pipeStart, 'display window START drifted');
  assert.equal(ampmSecs(disp[4], disp[5], disp[6]), pipeEnd,   'display window END drifted');

  // The CST half of the SAME object. It is the PST window plus the pipeline's
  // own DQE_PST_TO_CST shift, so it is derived here rather than restated --
  // the .pst check above passing said nothing about .cst, and the CST string
  // is the one managers actually read on the work-window pill (E2).
  const dispC = /cst:\s*'(\d{1,2}):(\d{2}) (AM|PM) [^']*?(\d{1,2}):(\d{2}) (PM|AM) CST'/.exec(configGs);
  assert.ok(dispC, 'DASHBOARD_WORK_WINDOW.cst not found / reshaped -- update this pin');
  assert.equal(ampmSecs(dispC[1], dispC[2], dispC[3]), pipeStart + pipe.toCst,
    'display window START (CST) drifted from pipeline start + DQE_PST_TO_CST');
  assert.equal(ampmSecs(dispC[4], dispC[5], dispC[6]), pipeEnd + pipe.toCst,
    'display window END (CST) drifted from pipeline end + DQE_PST_TO_CST');
});

// Batch 3 (owner note #5): the AFTER-HOURS window is the half-hour AFTER the
// work window -- [DQE_WINDOW_END, DQE_AFTER_HOURS_END) -- feeding only the
// additive AJ/AK columns. Its one mirror is the dashboard display pair
// DASHBOARD_AFTER_HOURS_WINDOW (Config.gs), derived here from the pipeline
// numbers exactly like the work window's, so the two windows can never
// overlap, gap, or drift apart.
test('S1/INV-06 (Batch 3): the after-hours window starts where the work window ends, and its display mirror agrees', function () {
  const pipe = pipelineWindow_();
  assert.ok(pipe.afterEnd > pipe.end, 'DQE_AFTER_HOURS_END must lie after DQE_WINDOW_END');
  assert.equal(pipe.afterEnd - pipe.end, 30 * 60, 'the owner ruled a HARD 5:30 PM CST cutoff: exactly one half-hour');
  const blk = /const DASHBOARD_AFTER_HOURS_WINDOW = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(configGs);
  assert.ok(blk, 'DASHBOARD_AFTER_HOURS_WINDOW not found / reshaped -- update this pin');
  const disp = /pst:\s*'(\d{1,2}):(\d{2}) (AM|PM) [^']*?(\d{1,2}):(\d{2}) (PM|AM) PST'/.exec(blk[1]);
  const dispC = /cst:\s*'(\d{1,2}):(\d{2}) (AM|PM) [^']*?(\d{1,2}):(\d{2}) (PM|AM) CST'/.exec(blk[1]);
  assert.ok(disp && dispC, 'DASHBOARD_AFTER_HOURS_WINDOW.pst/.cst not found / reshaped');
  const ampmSecs = function (h, m, ap) { let hh = (+h) % 12; if (ap === 'PM') hh += 12; return hh * 3600 + (+m) * 60; };
  assert.equal(ampmSecs(disp[1], disp[2], disp[3]), pipe.end, 'after-hours display START (PST) != DQE_WINDOW_END');
  assert.equal(ampmSecs(disp[4], disp[5], disp[6]), pipe.afterEnd, 'after-hours display END (PST) != DQE_AFTER_HOURS_END');
  assert.equal(ampmSecs(dispC[1], dispC[2], dispC[3]), pipe.end + pipe.toCst, 'after-hours display START (CST) drifted');
  assert.equal(ampmSecs(dispC[4], dispC[5], dispC[6]), pipe.afterEnd + pipe.toCst, 'after-hours display END (CST) drifted');
  // The dashboard column map names the pair at the positions the build writes.
  assert.match(configGs, /AFTER_HOURS_ANSWERED:\s*36/, 'HISTORICAL_COLS.AFTER_HOURS_ANSWERED = 36 (AJ)');
  assert.match(configGs, /AFTER_HOURS_TTT_SEC:\s*37/, 'HISTORICAL_COLS.AFTER_HOURS_TTT_SEC = 37 (AK)');
  const buildSrc = read('apps-script/cdr-import/buildDQEHistoricalData.js');
  assert.match(buildSrc, /const DQE_WRITE_WIDTH = 37;/, 'the build writes 37 columns');
});

// The FOURTH copy, and the one with the worst track record: DQEdrilldown.js
// re-implements the INV-06 window with its own constants (CLAUDE.md: it has
// drifted from the build three times, each time contradicting the build during
// the investigation the drill exists to serve). dqe-drilldown-parity.test.js
// drives both with a fixture and would catch SOME window drift -- its Q4 leg
// sits at 05:00 PST -- but only where a fixture leg straddles the moved edge,
// so an END drift is invisible to it. This pin is unconditional.
test('S1/INV-06: the DQE drill-down\'s own window constants match the pipeline', function () {
  const pipe = pipelineWindow_();
  const dd = read('apps-script/cdr-report/DQEdrilldown.js');
  const ddStart = /DQE_DD_WINDOW_START\s*=\s*([^;]+);/.exec(dd);
  const ddEnd   = /DQE_DD_WINDOW_END\s*=\s*([^;]+);/.exec(dd);
  assert.ok(ddStart && ddEnd,
    'DQE_DD_WINDOW_START/END not found in DQEdrilldown.js -- if the drill now '
    + 'reads the pipeline constants directly, delete this pin; if it was '
    + 'renamed, update it. Do not let it become unpinned.');
  assert.equal(windowSecs_(ddStart[1], 'DQE_DD_WINDOW_START'), pipe.start,
    'the drill-down window START drifted from the pipeline -- the drill would '
    + 'attribute legs the build does not count (INV-06)');
  assert.equal(windowSecs_(ddEnd[1], 'DQE_DD_WINDOW_END'), pipe.end,
    'the drill-down window END drifted from the pipeline -- the drill would '
    + 'attribute legs the build does not count (INV-06)');
});

// ---- F1 / F2 (broad-scan 2026-09-09): two conventions that were WRITTEN as
// obligations and enforced by nothing -- the C2 corollary gap. Both are the
// repo's recurring shape: a list you must remember to join, where forgetting
// is invisible until the surface it guards breaks in production.

// F1. drive-admin.js's MODALS list is hand-copied from the ROUTER TABLE in
// script-4-nav.html. Nothing compared them, and the gap had already
// materialised: '/admin/coaching' shipped with no rendered coverage at all.
// This pins every kind:'modal' route to either the driver's list or a
// documented exemption, so a new modal route cannot join the router silently.
const DRIVER_MODAL_EXEMPT = {
  // Report modals are a SEPARATE coverage question (admin-only while being
  // vetted, and their payload fixtures are not built by gen-phase3.js).
  // Listed here so the omission is deliberate and visible rather than an
  // accident of who last edited the driver.
  //
  // 6c: 'outbound-modal' LEFT this list. Its two RPCs were already mocked in
  // build-harness.js, so the stated reason had gone stale -- and a release
  // runbook whose last step is "add the driver afterwards" is how a surface
  // reaches managers with no rendered coverage at all. The driver goes in
  // BEFORE the release, not after it.
  //
  // EXC-2 (2026-11-06): 'inbound-modal' LEFT too. drive-admin.js has driven it
  // since SB-5 (its mock is in build-harness.js) and drive-exceptions.js since
  // EXC-2, so the entry only hid that the hole had closed. The third F1 pin
  // below now fails on an exemption for a modal a driver opens.
};

test('F1: every modal route in the router is driven by drive-admin.js or documented as exempt', function () {
  const nav = read('script-4-nav.html', DASH);
  const routed = [];
  for (const m of nav.matchAll(/'(\/[^']+)':\s*\{\s*kind:\s*'modal',\s*modalId:\s*'([^']+)'/g)) {
    routed.push({ route: m[1], modalId: m[2] });
  }
  assert.ok(routed.length >= 7,
    'the router table parse found only ' + routed.length + ' modal routes -- the '
    + 'table was reshaped and this pin can no longer read it. Fix the pin.');

  // Scan EVERY asserting driver the gate runs, not just drive-admin: the
  // Individual Report modal is driven by drive-smoke + drive-f13, and a pin
  // that looked only at drive-admin would have called it uncovered. The
  // driver list is read from ci.mjs's STAGES so it follows the real gate.
  const ci = read('tools/ui-harness/ci.mjs');
  // SPEED-2: a driver may carry arguments (drive-smoke runs as two role shards).
  const driverFiles = [...new Set([...ci.matchAll(/\['node',\s*\['(drive-[a-z0-9-]+\.js)'/g)].map((m) => m[1]))];
  assert.ok(driverFiles.length >= 5,
    'only ' + driverFiles.length + ' asserting drivers parsed out of ci.mjs -- '
    + 'the STAGES table was reshaped. Fix the pin.');
  const driven = new Set();
  for (const df of driverFiles) {
    const src = read('tools/ui-harness/' + df);
    for (const m of src.matchAll(/#([a-z0-9-]+-modal)\b/g)) driven.add(m[1]);
  }

  const uncovered = routed
    .filter((r) => !driven.has(r.modalId) && !(r.modalId in DRIVER_MODAL_EXEMPT))
    .map((r) => r.route + ' (#' + r.modalId + ')');

  assert.deepEqual(uncovered, [],
    'modal route(s) with NO rendered-gate coverage and no documented exemption: '
    + uncovered.join(', ') + '. Add each to drive-admin.js\'s MODALS list (its '
    + 'RPCs must be mocked in build-harness.js first), or add it to '
    + 'DRIVER_MODAL_EXEMPT here with the reason. A modal nothing ever OPENS is '
    + 'how the header dept-selector ReferenceError reached production.');
});

test('F1: no DRIVER_MODAL_EXEMPT entry names a modal an asserting driver already opens', function () {
  const ci = read('tools/ui-harness/ci.mjs');
  const driverFiles = [...new Set([...ci.matchAll(/\['node',\s*\['(drive-[a-z0-9-]+\.js)'/g)].map((m) => m[1]))];
  const driven = new Set();
  for (const df of driverFiles) {
    for (const m of read('tools/ui-harness/' + df).matchAll(/#([a-z0-9-]+-modal)\b/g)) driven.add(m[1]);
  }
  const covered = Object.keys(DRIVER_MODAL_EXEMPT).filter((id) => driven.has(id));
  assert.deepEqual(covered, [],
    'DRIVER_MODAL_EXEMPT lists modal(s) a driver already opens: ' + covered.join(', ')
    + '. Drop the exemption -- it documents a hole that has closed.');
});

test('F1: every DRIVER_MODAL_EXEMPT entry still names a real modal route', function () {
  const nav = read('script-4-nav.html', DASH);
  const routedIds = new Set();
  for (const m of nav.matchAll(/kind:\s*'modal',\s*modalId:\s*'([^']+)'/g)) routedIds.add(m[1]);
  const stale = Object.keys(DRIVER_MODAL_EXEMPT).filter((id) => !routedIds.has(id));
  assert.deepEqual(stale, [],
    'DRIVER_MODAL_EXEMPT names modal id(s) the router no longer has: ' + stale.join(', ')
    + '. Drop them -- a stale exemption silently widens the hole it documents.');
});

// F2. Eight engines gate their handler BODY on an `*_ENABLED` Script Property,
// so an installed trigger whose flag is off fires and returns immediately.
// svc()'s optional `flagProp` is what makes the Health page say so ("installed
// but DISABLED -- every run is a no-op" / "NO trigger installed but
// flag=true"). CLAUDE.md states that a new flag-gated engine MUST pass it;
// nothing checked, so a ninth engine would silently inherit the old blind spot.
test('F2: every *_ENABLED-gated engine passes its flagProp to svc()', function () {
  const health = read('SystemHealth.gs', DASH);
  // Extract the flags actually PASSED TO svc(), by walking each call's
  // balanced parens. A first draft just grepped SystemHealth.gs for the flag
  // string and passed even after the argument was deleted -- the flag is also
  // named in hint text and the property inventory. A check that stays green
  // when its subject is gone is worse than no check.
  const svcFlags = new Set();
  for (let i = health.indexOf('svc('); i !== -1; i = health.indexOf('svc(', i + 1)) {
    let depth = 0, j = i + 3;
    for (; j < health.length; j++) {
      if (health[j] === '(') depth++;
      else if (health[j] === ')') { depth--; if (depth === 0) break; }
    }
    const call = health.slice(i, j + 1);
    for (const m of call.matchAll(/'([A-Z0-9_]+_ENABLED)'/g)) svcFlags.add(m[1]);
  }
  assert.ok(svcFlags.size >= 6,
    'only ' + svcFlags.size + ' flagProps parsed out of svc() calls -- the call '
    + 'shape changed and this pin can no longer read it. Fix the pin.');

  // The engines, discovered from their own files rather than restated here:
  // a handler that reads `<X>_ENABLED` is flag-gated by definition.
  const dir = path.join(ROOT, 'apps-script', 'department-dashboard');
  const engines = new Set();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.gs'))) {
    if (f === 'SystemHealth.gs' || f === 'Config.gs') continue;   // reader + registry, not engines
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    // An ENGINE is a flag-gated TRIGGER handler. A file that reads an
    // `*_ENABLED` property but installs no trigger is a feature flag
    // (AGENT_ROLE_ENABLED, LOGIN_NOTIFY_ENABLED in Auth.gs) -- svc() reports
    // TRIGGERS, so those correctly have no flagProp and must not be demanded.
    if (!/ScriptApp\.newTrigger\(/.test(src)) continue;
    for (const m of src.matchAll(/getProperty\(\s*'([A-Z0-9_]+_ENABLED)'\s*\)/g)) engines.add(m[1]);
  }
  assert.ok(engines.size >= 6,
    'only ' + engines.size + ' flag-gated engines discovered -- the property read '
    + 'was reshaped and this pin can no longer see them. Fix the pin.');

  const missing = [...engines].filter((f) => !svcFlags.has(f)).sort();
  assert.deepEqual(missing, [],
    'flag-gated engine(s) whose flag is never passed to svc(): ' + missing.join(', ')
    + '. Pass it as svc()\'s last argument, or the Health page reports the trigger '
    + 'ARMED while every run is a no-op -- the exact blind spot flagProp exists to close.');
});

// ── R40: the per-execution DQE memo family resets together ────────────────
//
// Two globals memoize DQE-sheet-derived state for the length of one execution
// -- DQE_DATE_BOUNDS_MEMO_ (the date-column bounds) and DQE_SHEET_ROWS_MEMO_
// (the DAL row sets). Apps Script drops both at the end of a request, but a
// TEST harness ctx outlives every test in its file, so a suite that swaps the
// DQE fixture without nulling them serves the PREVIOUS test's data -- silently,
// as a wrong number rather than an error. That trap was documented in prose for
// the bounds memo; adding the second one made prose insufficient, because the
// failure mode is a suite that copies the reset it knows about and misses the
// one it does not. (This is exactly what happened when the rows memo landed:
// eight tests in two suites broke on stale fixtures.)
//
// So: the two are pinned to reset TOGETHER. Their scope is identical -- both
// are invalidated by precisely the same event, a fixture swap -- so a suite
// needing one always needs the other, and no suite legitimately resets only
// half. A further memo over the same sheet should join this list.
//
// KNOWN HOLE, measured and deliberately left open: this only sees suites that
// reset AT LEAST ONE member. A suite that swaps the DQE fixture and resets
// NONE is invisible -- which is exactly how individual-report.test.js broke
// when R44 memoized the ext grid. The obvious widening ("any suite building a
// 'DQE Historical Data' fixture must reset the family") was measured against
// the current tree: it flags 20 suites, of which ~1 is real. Most are pipeline
// suites that build the fixture but never call a dashboard reader touching
// these memos. A 20-flag tripwire teaches people to add resets ritually or to
// suppress it, so it is NOT shipped. If you add a memo here and a suite starts
// failing on stale data, this paragraph is why it wasn't caught for you.
const DQE_EXEC_MEMOS = ['DQE_DATE_BOUNDS_MEMO_', 'DQE_SHEET_ROWS_MEMO_',
                        'DQE_DATE_COL_MEMO_', 'DQE_EXT_GRID_MEMO_'];

test('R40: a suite resetting one per-execution DQE memo resets the whole family', () => {
  const unitDir = path.join(ROOT, 'tests', 'unit');
  const offenders = [];
  let sawAny = 0;
  for (const f of fs.readdirSync(unitDir).filter((x) => x.endsWith('.test.js'))) {
    const src = fs.readFileSync(path.join(unitDir, f), 'utf8');
    // Only a suite that actually RESETS one of them is in scope; merely naming
    // a memo (this pin itself, or a doc comment) is not a reset.
    const resets = DQE_EXEC_MEMOS.filter(
      (m) => new RegExp('ctx\\.' + m + '\\s*=\\s*null').test(src));
    if (!resets.length) continue;
    sawAny++;
    const missing = DQE_EXEC_MEMOS.filter((m) => !resets.includes(m));
    if (missing.length) offenders.push(f + ' -> missing ' + missing.join(', '));
  }
  assert.ok(sawAny >= 4,
    'only ' + sawAny + ' suite(s) seen resetting a DQE execution memo -- the reset '
    + 'was reshaped and this pin can no longer see it. Fix the pin.');
  assert.deepEqual(offenders, [],
    'suite(s) resetting only part of the DQE per-execution memo family: '
    + offenders.join('; ') + '. Reset every memo in DQE_EXEC_MEMOS in the same '
    + 'install(), or the suite silently serves the previous fixture\'s DQE data.');
});

// ── R46 / roadmap 1a: the harness runs under the LIVE timezone split ────────
//
// The R46 shift (every converted DQE date cell landing at 23:00 of the previous
// day) shipped through 1,300 green tests because CI pins the process TZ to the
// script's AND the fake spreadsheet defaulted to that same zone, so script
// midnight and sheet midnight coincided in every fixture. The fake's default
// is now the live spreadsheet's zone (America/Mexico_City), which differs from
// the shim's script zone (America/Chicago) by an hour on summer dates. These
// two pins keep it that way: nobody may set the two zones equal again, and a
// suite that opts back into "same zone" must say why on the line.

test('R46: the fake spreadsheet\'s default timezone is NOT the shim\'s script timezone', () => {
  const fake = read('tests/harness/fakeSheet.js');
  const shim = read('tests/harness/shim.js');
  const def = /const tz = opts\.timeZone \|\| '([^']+)'/.exec(fake);
  const script = /getScriptTimeZone: function \(\) \{ return '([^']+)'; \}/.exec(shim);
  assert.ok(def, 'fakeSheet.js: the default-timezone line was reshaped; fix this pin');
  assert.ok(script, 'shim.js: Session.getScriptTimeZone was reshaped; fix this pin');
  assert.notEqual(def[1], script[1],
    'the fake spreadsheet defaults to the script timezone (' + def[1] + '): script midnight '
    + 'and sheet midnight then coincide in every fixture and a TZ-blind date writer passes -- '
    + 'the R46 class. Keep the default on the live spreadsheet zone.');
  assert.equal(def[1], 'America/Mexico_City',
    'the default should be the LIVE spreadsheet zone, not merely a different one');
});

test('R46: a suite that pins its fixture back to the script timezone says why (same-tz:)', () => {
  const unitDir = path.join(ROOT, 'tests', 'unit');
  const offenders = [];
  for (const f of fs.readdirSync(unitDir).filter((x) => x.endsWith('.test.js'))) {
    const lines = fs.readFileSync(path.join(unitDir, f), 'utf8').split('\n');
    lines.forEach((ln, i) => {
      if (/timeZone:\s*'America\/Chicago'/.test(ln) && !/same-tz:/.test(ln)) {
        offenders.push(f + ':' + (i + 1));
      }
    });
  }
  assert.deepEqual(offenders, [],
    'fixture(s) pinned to the script timezone without a `// same-tz: <reason>` on the line: '
    + offenders.join(', ') + '. Drop the argument (the default is the live split) or state '
    + 'why this suite needs script midnight == sheet midnight.');
});

// ── 6c: the Outbound release is a PAIR, never half of one ──────────────────
//
// The report is feature-complete and admin-only only while it is vetted.
// Releasing it means two edits in two files: flip
// OutboundReport.gs::OUTBOUND_VETTING_GATE_ to false, AND drop
// `data-admin-only` + the inline display:none from #outbound-report-btn.
//
// Either half alone is a shipped defect, in opposite directions: a visible
// menu item over a still-throwing server reads to a manager as a broken app;
// a released server behind a hidden button reaches nobody and looks like the
// release simply did not work. Nothing compared the two before this pin, and
// the release runbook's own step 3 names both -- exactly the shape that gets
// half-done at the end of a long operator session.
test('6c: the outbound vetting gate and the My Department outbound surfaces are released TOGETHER', function () {
  const gs = read('OutboundReport.gs', DASH);
  const m = gs.match(/var OUTBOUND_VETTING_GATE_ = (true|false);/);
  assert.ok(m, 'OUTBOUND_VETTING_GATE_ is missing from OutboundReport.gs — it is '
    + 'the documented release switch (Operator State #63); do not inline the '
    + 'role check back into outboundResolveRequest_.');
  const gated = m[1] === 'true';

  // The throw must actually READ the switch, or flipping it does nothing.
  assert.match(gs, /if \(OUTBOUND_VETTING_GATE_ && user\.role !== 'admin'\)/,
    'the admin-only throw no longer reads OUTBOUND_VETTING_GATE_ — the switch '
    + 'is decorative and the release would be a no-op.');

  const html = read('dashboard.html', DASH);
  // G3: the Outbound report MODAL and its menu item are retired -- the
  // release pair is the gate + the My Department surfaces below. A menu item
  // or modal coming back would be a SECOND release surface this pin does not
  // move, so their return fails here.
  assert.ok(!/id="outbound-report-btn"/.test(html) && !/id="outbound-modal"/.test(html),
    'the retired Outbound modal / menu item is back in dashboard.html (G3) -- '
    + 'its content lives on My Department; add the surface to this pin if it is intended.');
  assert.match(read('script-4-nav.html', DASH),
    /'\/report\/outbound':\s*\{ kind: 'page',\s*page: 'dept', callbacks: true \}/,
    'legacy #/report/outbound links land on the My Department Callbacks fold (G3)');

  // Batch D: the My Department Inbound | Outbound | Both switch reads the
  // same server gate (getDeptOutboundSummary -> outboundResolveRequest_) and
  // its own visibility IS the client permission, so it moves with the button.
  const sw = html.match(/<div[^>]*id="dept-dir-switch"[\s\S]*?>/);
  assert.ok(sw, '#dept-dir-switch is missing from dashboard.html');
  const swHidden = /data-admin-only/.test(sw[0]) && /style="display:none;"/.test(sw[0]);
  const swShown = !/data-admin-only/.test(sw[0]) && !/style="display:none;"/.test(sw[0]);
  assert.ok(gated ? swHidden : swShown,
    'OUTBOUND_VETTING_GATE_ is ' + gated + ' but #dept-dir-switch is '
    + (swHidden ? 'hidden' : 'visible') + ' -- release (or hold) the direction switch '
    + 'in the same commit as the Outbound report (Operator State #63).');
  assert.match(gs, /function getDeptOutboundSummary\(req\) \{\n  var scope = outboundResolveRequest_\(req\);/,
    'the dept outbound view must resolve through the SAME gate as the report');

  // Batch E1: the Insights Outbound fold rides the same pair -- same markup
  // rule, and its JS shows it only through the direction switch's visibility.
  const fold = html.match(/<details[^>]*id="ins-ob-fold"[\s\S]*?>/);
  assert.ok(fold, '#ins-ob-fold is missing from dashboard.html');
  const foldHidden = /data-admin-only/.test(fold[0]) && /style="display:none;"/.test(fold[0]);
  const foldShown = !/data-admin-only/.test(fold[0]) && !/style="display:none;"/.test(fold[0]);
  assert.ok(gated ? foldHidden : foldShown,
    'OUTBOUND_VETTING_GATE_ is ' + gated + ' but #ins-ob-fold is ' + (foldHidden ? 'hidden' : 'visible')
    + ' -- release (or hold) the Insights Outbound fold with the report (Operator State #63).');
  assert.match(read('script-8-insights.html', DASH),
    // UX-1: the window is the page's (obSectionWindow_), so the guard is just "no window".
    // Step 3 (owner 2026-10-16): the fold is the brief's Outbound row, so it no
    // longer follows the outbound COLUMNS toggle -- obAllowed_ directly.
    // RP-1 (#99): an admin's pause shows the note in its place (no fetch).
    /var allowed = \(typeof obAllowed_ === 'function'\) && obAllowed_\(\);\n\s*if \(allowed && typeof reportPaused_ === 'function' && reportPaused_\('outbound'\)\) \{ insObPaused_\(\); return; \}[^\n]*\n\s*if \(!allowed \|\| !meta\) \{ insObHide_\(\); return; \}/,
    'the Insights Outbound fold must take its permission from obAllowed_ (the ONE client gate)');

  // G1: the Insights Callbacks fold (the Outbound report moving onto My
  // Department) rides the same pair, and takes its permission from the
  // ONE client gate, obAllowed_ (Step 3: no longer the columns toggle).
  const cbFold = html.match(/<details[^>]*id="ins-cb-fold"[\s\S]*?>/);
  assert.ok(cbFold, '#ins-cb-fold is missing from dashboard.html');
  const cbHidden = /data-admin-only/.test(cbFold[0]) && /style="display:none;"/.test(cbFold[0]);
  const cbShown = !/data-admin-only/.test(cbFold[0]) && !/style="display:none;"/.test(cbFold[0]);
  assert.ok(gated ? cbHidden : cbShown,
    'OUTBOUND_VETTING_GATE_ is ' + gated + ' but #ins-cb-fold is ' + (cbHidden ? 'hidden' : 'visible')
    + ' -- release (or hold) the Insights Callbacks fold with the report (Operator State #63).');
  assert.match(read('script-8-insights.html', DASH),
    /var allowed = \(typeof obAllowed_ === 'function'\) && obAllowed_\(\);\n\s*if \(!w \|\| !allowed\) \{ fold\.style\.display = 'none';/,
    'the Insights Callbacks fold must take its permission from obAllowed_');

  // Batch E2: the Overview tiles' outbound line is stripped on serve while the
  // gate stands, and FAILS CLOSED when OutboundReport.gs is not loaded.
  assert.match(read('CompanyOverview.gs', DASH),
    // RP-1 (#99): or while an admin has outbound reporting paused for managers.
    /if \(typeof OUTBOUND_VETTING_GATE_ === 'undefined' \|\| OUTBOUND_VETTING_GATE_\n\s*\|\| \(typeof reportPausedFor_ === 'function' && reportPausedFor_\('outbound', user\)\)\) \{\n\s*delete out\.outboundCoverageStart;\n\s*if \(Array\.isArray\(out\.depts\)\) out\.depts\.forEach\(function \(d\) \{ if \(d\) delete d\.outbound; \}\);/,
    'personalizeOverview_ must strip the tiles\' outbound line for non-admins while OUTBOUND_VETTING_GATE_ stands');
});

// DRL-1 (owner 2026-12-10): the Direct Calls data goes to managers the same
// way the outbound views did -- one code switch, released in ONE commit with
// the client surfaces that show it (Operator State #98). Half a release is
// the failure both ways: a released server under hidden surfaces reaches
// nobody; un-hidden surfaces over a held server throw at every manager. The
// Overview tile's direct-line row is NOT part of it (OVD-1 strips it always).
test('DRL-1: the Direct Calls release switch and the manager surfaces are released TOGETHER', function () {
  const gs = read('DirectCallReport.gs', DASH);
  const m = gs.match(/var DIRECT_VETTING_GATE_ = (true|false);/);
  assert.ok(m, 'DIRECT_VETTING_GATE_ is missing from DirectCallReport.gs -- it is the documented '
    + 'release switch (Operator State #98); do not inline a role check instead.');
  const gated = m[1] === 'true';
  // Both server gates must READ the switch, or flipping it does nothing.
  assert.match(gs, /function directVettingGated_\(\) \{\n  return DIRECT_VETTING_GATE_ !== false;\n\}/);
  assert.match(gs, /if \(directVettingGated_\(\) && user\.role !== 'admin'\) \{/,
    'the report\'s admin-only throw no longer reads the switch');
  assert.match(read('AgentDay.gs', DASH),
    /function agentDayDirectAccess_\(user\) \{\s*var released = typeof directVettingGated_ === 'function' && !directVettingGated_\(\);[\s\S]{0,200}?ok: \(\(!!user && user\.role === 'admin'\) \|\| released\) && !paused/,
    'the agent panel\'s per-call list no longer reads the switch');

  const html = read('dashboard.html', DASH);
  const btn = html.match(/<button[^>]*data-dir-pick="direct"[^>]*>/);
  const panel = html.match(/<div[^>]*id="dept-team-direct"[^>]*>/);
  // RP-1 (#99): the Direct "under construction" note beside the switch.
  const pauseNote = html.match(/<span[^>]*dept-dir-paused[^>]*data-paused-text="direct"[^>]*>/);
  assert.ok(btn && panel && pauseNote, 'the Direct button, #dept-team-direct or the Direct pause note is missing from dashboard.html');
  const s5 = read('script-5-dept.html', DASH);
  const tdc = s5.slice(s5.indexOf('function tdcActive_()'), s5.indexOf('function tdcKey_()'));
  const adminOnlyTdc = /USER\.role === 'admin'\s*&& document\.body\.getAttribute\('data-view-as'\) !== 'manager'/.test(tdc);
  const s10 = read('script-10-escalations.html', DASH);
  const sd = (s10.match(/const showDirect = [^;]*;/) || [''])[0];
  const held = {
    'the Direct button keeps data-admin-only': /data-admin-only/.test(btn[0]),
    '#dept-team-direct keeps data-admin-only': /data-admin-only/.test(panel[0]),
    'the Direct pause note keeps data-admin-only': /data-admin-only/.test(pauseNote[0]),
    'tdcActive_ is admin-only (and off in View-as)': adminOnlyTdc,
    'the agent panel\'s showDirect needs isAdminView_()': /isAdminView_\(\)/.test(sd),
  };
  Object.keys(held).forEach(function (k) {
    assert.equal(held[k], gated, 'DIRECT_VETTING_GATE_ is ' + gated + ' but "' + k + '" is ' + held[k]
      + ' -- release (or hold) the Direct Calls server switch and every manager surface in ONE commit '
      + '(Operator State #98).');
  });
  // Never part of this release: the Overview tile's direct-line row.
  const co = read('CompanyOverview.gs', DASH);
  assert.match(co, /delete d\.direct/, 'OVD-1: the Overview direct-line row stays admin-only (owner 2026-12-10)');
});

// G2 (owner 2026-10-08): Callbacks by department lives on the Overview,
// ADMIN-ONLY FOREVER (it is a company view; a manager's page is one
// department) and LAZY (a company-wide Neon read must never ride the
// Overview landing or its 5-minute auto-refresh). It is deliberately NOT in
// the 6c release pair above: releasing the Outbound report must not reveal it.
test('G2: the Overview Callbacks-by-department section is admin-only and fetches only when opened', function () {
  const html = read('dashboard.html', DASH);
  const fold = html.match(/<details[^>]*id="ov-cbdept-fold"[\s\S]*?>/);
  assert.ok(fold, '#ov-cbdept-fold is missing from dashboard.html');
  assert.ok(/data-admin-only/.test(fold[0]) && /style="display:none;"/.test(fold[0]),
    '#ov-cbdept-fold must stay data-admin-only + display:none whatever OUTBOUND_VETTING_GATE_ says');
  const s3 = read('script-3-overview.html', DASH);
  const i = s3.indexOf('function ovCbDeptSync_(');
  assert.ok(i !== -1, 'ovCbDeptSync_ not found -- update this pin');
  const body = s3.slice(i, s3.indexOf('\n  }\n', i));
  assert.match(body, /if \(!fold \|\| !fold\.open \|\| USER\.role !== 'admin'\) return;/,
    'ovCbDeptSync_ must refuse to fetch unless the fold is open AND the viewer is an admin');
  assert.match(body, /\.getOutboundReport\(\{ from: r\.from, to: r\.to, department: '' \}\)/,
    'the section reads the company view of the SAME report the modal does');
  const j = s3.indexOf('function ovLoad_(');
  const load = s3.slice(j, s3.indexOf('\n  }\n', j));
  assert.ok(!/ovCbDept/.test(load), 'ovLoad_ (the landing + the 5-minute auto-refresh) must never touch the section');
  const calls = (s3.match(/ovCbDeptSync_\(\);/g) || []).length;   // call sites, not the declaration
  assert.equal(calls, 2, 'ovCbDeptSync_ is called from the fold toggle and the window switch ONLY (saw ' + calls + ')');
});

// R49 (owner ruling 2026-09-16): the CSR queue family's work window floors at
// 6:00 AM PST, half an hour before INV-06's. That makes the floor a THIRD
// member of the INV-06 pin family, with three copies that must agree:
//   - DQE_EARLY_WINDOW_START / DQE_EARLY_QUEUES  (the build, source of truth)
//   - DQE_DD_EARLY_WINDOW_START / DQE_DD_EARLY_QUEUES  (DQEdrilldown's mirror)
//   - DASHBOARD_EARLY_WINDOW  (Config.gs display strings, both zones)
// The queue LIST matters as much as the number: a queue missing from one copy
// makes that surface disagree with the build for exactly the half hour the
// change exists to capture -- and only for one queue, which is the hardest
// kind of drift to notice.
test('S1/INV-06 (R49): the CSR-family early floor and its queue list agree across all three copies', function () {
  const build = read('apps-script/cdr-import/buildDQEHistoricalData.js');
  const pipe  = pipelineWindow_();

  const earlyExpr = /const DQE_EARLY_WINDOW_START\s*=\s*([^;]+);/.exec(build);
  assert.ok(earlyExpr, 'DQE_EARLY_WINDOW_START not found -- update this pin');
  const early = windowSecs_(earlyExpr[1], 'DQE_EARLY_WINDOW_START');
  assert.ok(early < pipe.start,
    'the early floor must be EARLIER than the standard one, else it is not a widening');
  assert.equal(pipe.start - early, 30 * 60,
    'the owner ruled 8:00 AM CST: exactly one half-hour before the standard floor');

  // Reads a string-array literal whether it is bound with `=` (the two
  // pipeline copies) or is an object KEY (`queues:` in the frozen dashboard
  // object), and whether or not it is wrapped in Object.freeze.
  const qList = function (src, name) {
    const bind = name.slice(-1) === ':' ? name : name + '\\s*=';
    const m = new RegExp(bind + '\\s*(?:Object\\.freeze\\(\\s*)?\\[([^\\]]*)\\]').exec(src);
    assert.ok(m, name + ' not found / reshaped -- update this pin');
    return m[1].split(',').map(function (s) { return s.trim().replace(/^["']|["']$/g, ''); })
               .filter(Boolean).sort();
  };
  const buildQs = qList(build, 'DQE_EARLY_QUEUES');
  assert.ok(buildQs.length, 'DQE_EARLY_QUEUES is empty -- the change would be a no-op');

  // The build's own CSR_QUEUES is a DIFFERENT list with a different job (CSR
  // Avg Abd Wait). Pinning them APART stops a future "tidy-up" merging them,
  // which would silently move a stored duration on every row.
  const csrQs = qList(build, 'DQE_CSR_QUEUES');
  assert.notDeepEqual(buildQs, csrQs,
    'DQE_EARLY_QUEUES and DQE_CSR_QUEUES are deliberately different lists');

  const dd = read('apps-script/cdr-report/DQEdrilldown.js');
  const ddExpr = /var DQE_DD_EARLY_WINDOW_START\s*=\s*([^;]+);/.exec(dd);
  assert.ok(ddExpr, 'DQE_DD_EARLY_WINDOW_START not found in DQEdrilldown.js -- update this pin');
  assert.equal(windowSecs_(ddExpr[1], 'DQE_DD_EARLY_WINDOW_START'), early,
    'the drill-down early floor drifted from the build');
  assert.deepEqual(qList(dd, 'DQE_DD_EARLY_QUEUES'), buildQs,
    'the drill-down early-queue LIST drifted from the build');

  const blk = /const DASHBOARD_EARLY_WINDOW = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(configGs);
  assert.ok(blk, 'DASHBOARD_EARLY_WINDOW not found / reshaped -- update this pin');
  const ampmSecs = function (h, m, ap) { let hh = (+h) % 12; if (ap === 'PM') hh += 12; return hh * 3600 + (+m) * 60; };
  const disp  = /pst:\s*'(\d{1,2}):(\d{2}) (AM|PM) [^']*?(\d{1,2}):(\d{2}) (PM|AM) PST'/.exec(blk[1]);
  const dispC = /cst:\s*'(\d{1,2}):(\d{2}) (AM|PM) [^']*?(\d{1,2}):(\d{2}) (PM|AM) CST'/.exec(blk[1]);
  assert.ok(disp && dispC, 'DASHBOARD_EARLY_WINDOW.pst/.cst not found / reshaped');
  assert.equal(ampmSecs(disp[1], disp[2], disp[3]), early, 'early display START (PST) != DQE_EARLY_WINDOW_START');
  assert.equal(ampmSecs(disp[4], disp[5], disp[6]), pipe.end, 'early display END (PST) != DQE_WINDOW_END');
  assert.equal(ampmSecs(dispC[1], dispC[2], dispC[3]), early + pipe.toCst, 'early display START (CST) drifted');
  assert.equal(ampmSecs(dispC[4], dispC[5], dispC[6]), pipe.end + pipe.toCst, 'early display END (CST) drifted');
  assert.deepEqual(qList(blk[1], 'queues:'), buildQs,
    'the dashboard early-queue LIST drifted from the build');

  // PC-9 (broad-scan 2026-10-01): the inbound/outbound QUERY mirror. Its early
  // start must equal the build's floor, and its queue set must be DERIVED from
  // DASHBOARD_EARLY_WINDOW.queues (pinned equal to the build just above) rather
  // than kept as a seventh list.
  const inbBlk = /const INBOUND_WORK_WINDOW_PST = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(configGs);
  assert.ok(inbBlk, 'INBOUND_WORK_WINDOW_PST not found / reshaped -- update this pin');
  const inbEarly = /earlyStart:\s*'(\d{2}):(\d{2}):(\d{2})'/.exec(inbBlk[1]);
  assert.ok(inbEarly, 'INBOUND_WORK_WINDOW_PST.earlyStart not found -- the R49 floor is missing from the query mirror');
  assert.equal((+inbEarly[1]) * 3600 + (+inbEarly[2]) * 60 + (+inbEarly[3]), early,
    'INBOUND_WORK_WINDOW_PST.earlyStart != DQE_EARLY_WINDOW_START');
  const inbRpt = read('apps-script/department-dashboard/InboundReport.gs');
  assert.match(inbRpt, /function inboundEarlyQueueSet_\(\)[\s\S]{0,200}DASHBOARD_EARLY_WINDOW\.queues/,
    'inboundEarlyQueueSet_ must derive from DASHBOARD_EARLY_WINDOW.queues');
  assert.match(inbRpt, /c\.call_start >= " \+ inboundWindowStartSql_\(\)/,
    'the inbound window clause must floor through inboundWindowStartSql_, not a flat start');
  assert.match(read('apps-script/department-dashboard/OutboundReport.gs'), /inboundWindowStartFor_\(row\[10\], earlySet\)/,
    'the Outbound sheet fallback must floor per entry queue (inboundWindowStartFor_)');

  // The FIFTH mirror, qcdDqeDiagnostic.js (cdr-import, same project as the
  // build), takes the floor from the build's helper rather than keeping a copy
  // -- so there is no constant to pin equal, only a way of doing it wrong: a
  // bare comparison against DQE_WINDOW_START in its DQE-side gate or its
  // orphan cause, which is exactly the flat 6:30 that read INCONCLUSIVE
  // against the stored rows the day after R49 deployed (2026-09-17).
  const diag = read('apps-script/cdr-import/qcdDqeDiagnostic.js');
  assert.match(diag, /startPST >= dqeWindowStartForQueue_\(queueName\)/,
    'the diagnostic DQE-side gate must floor through dqeWindowStartForQueue_');
  assert.match(diag, /leg\.startPST < dqeWindowStartForQueue_\(leg\.queueName\)/,
    'the diagnostic orphan cause must floor through dqeWindowStartForQueue_');
  assert.doesNotMatch(diag, /startPST >= DQE_WINDOW_START\b/,
    'a bare DQE_WINDOW_START floor in the diagnostic is the drift that already happened once');
  assert.match(diag, /const QDD_EARLY_WINDOW_START_ = DQE_EARLY_WINDOW_START;/,
    'the census early edge derives from the build constant, not a third 6:00');

  // The SIXTH mirror (P-5, 2026-09-17): queueSplitSample.js re-derives the
  // build's queueLegs gate to list the call ids behind col AI, and it shipped
  // with the same flat floor the diagnostic had (plus no R18e fallback), so its
  // self-check read MISMATCH for every CSR-family agent with an early leg. Same
  // shape of pin: the floor must come from the helper, never the constant, and
  // the CallQueue-ext fallback must be present.
  const sample = read('apps-script/cdr-import/queueSplitSample.js');
  assert.match(sample, /startPST >= dqeWindowStartForQueue_\(l\.queueName\)/,
    'the queue-split sample must floor through dqeWindowStartForQueue_');
  assert.doesNotMatch(sample, /startPST >= DQE_WINDOW_START\b/,
    'a bare DQE_WINDOW_START floor in the queue-split sample is the P-5 drift');
  assert.match(sample, /queueNameByExt\[cqMatch\[1\]\]/,
    'the queue-split sample must carry the R18e CallQueue-ext fallback');
  assert.match(sample, /\/\^CallQueue\\s\*\\\(\(\\d\+\)\\\)\$\/i/,
    'the fallback must match the CALLER field shape the build matches');
});

// DD-6 (2026-09-17): the sidebar's col-G (avg wait) rows are the one place the
// parity suite cannot reach -- col G is a MEAN, so no row set equals the cell
// -- and both remaining drifts lived exactly there: the pipeline's row-36
// mean is accumulated under `status !== "3"` and its row-40 mean under
// `status === "1"`, gates the sidebar's row-36 / row-40 col-7 predicates
// lacked. Pin the gate on BOTH sides, so a change to either shows up here.
test('DD-6 col-G status gates: the sidebar rows 36/40 carry the pipeline\'s status gates', function () {
  const pipe = read('apps-script/cdr-import/autoImport.js');
  const side = read('apps-script/cdr-report/dataFilters.js');

  // Pipeline row 36 col G: the r36_G accumulation sits inside a status !== "3" gate.
  const r36Gate = 'if (startDec > time600AM && startDec < time300PM && endDec < time300PM && isAQ && type !== "internal" && status !== "3") {';
  const r36Block = q40Block_(pipe, r36Gate, 'pipeline row-36 gate');
  assert.match(r36Block, /r36_G_sum \+= waitDec/, 'r36_G accumulates inside the status !== "3" gate');
  // Pipeline row 40 col G: nonCsrWaitSumDec accumulates inside the status === "1" branch.
  const s1Block = q40Block_(pipe, 'if (status === "1") {', 'pipeline status-1 branch');
  assert.match(s1Block, /nonCsrWaitSumDec \+= waitDec/, 'row-40 col G accumulates inside status === "1"');
  assert.match(pipe, /res40\.nonCsrWaitSumDec \/ res40\.nonCsrWaitCount/, 'row 40 col G is the nonCsr mean');

  // Sidebar row 36 col 7 carries status !== "3"; row 40 col 7 carries status === "1".
  const side36 = q40Block_(side, 'if (targetRow === 36) {', 'sidebar row-36 block');
  assert.match(side36,
    /targetCol === 7 && [^\n]*queueName === "a_q_csr" && type === "incoming" && status !== "3" && abandoned !== "abandoned" && waitDec >= 0/,
    'sidebar row 36 col G must carry the pipeline\'s status !== "3" gate');
  const side40 = q40Block_(side, 'if (targetRow === 40 && is630to1500 && queueName === q40_name) {', 'sidebar row-40 block');
  assert.match(side40, /targetCol === 7 && status === "1" && !isCSR && abandoned !== "abandoned" && waitDec >= 0/,
    'sidebar row 40 col G must carry the pipeline\'s status === "1" gate');
});

// T-5 (2026-09-18): deploy.sh gates the LIVE push on the same three jobs
// ci.yml runs, with CI=1 so a missing eslint / playwright FAILS the gate (the
// F-9 rule) instead of skipping. Without the lint gate a box without eslint
// could push live what the PR's blocking `lint` job would reject.
test('T-5: deploy.sh runs npm run ci, lint:gas and ci:ui with CI=1 inside the DEPLOY_SKIP_CI gate', function () {
  const sh = read('scripts/deploy.sh');
  const gate = /if \[ "\$\{DEPLOY_SKIP_CI:-\}" != "1" \]; then([\s\S]*?)\nfi\n/.exec(sh);
  assert.ok(gate, 'the DEPLOY_SKIP_CI gate block is missing or reshaped');
  assert.match(gate[1], /TZ="\$CI_TZ" npm run ci\b/, 'npm run ci inside the gate');
  assert.match(gate[1], /CI=1 TZ="\$CI_TZ" npm run lint:gas/, 'lint:gas inside the gate, with CI=1 (absence must FAIL)');
  assert.match(gate[1], /CI=1 TZ="\$CI_TZ" npm run ci:ui/, 'ci:ui inside the gate, with CI=1 (absence must FAIL)');
  // The two skip-or-fail switches the gate relies on must still exist.
  assert.match(read('scripts/lint-gas.mjs'), /process\.env\.CI/, 'lint-gas keeps its CI=true absence-fails branch');
  assert.match(read('tools/ui-harness/ci.mjs'), /process\.env\.CI/, 'ci.mjs keeps its CI=true absence-fails branch');
});

// ── H3 (2026-09-17): one global scope per project, so a top-level name
// declared in two files of the SAME project silently resolves to whichever
// file loads last -- the `onOpen` collision CLAUDE.md warns about, and the
// class no selective-load suite can see (each loadGas call reads a subset).
// Ported from team-tools' F2c pin. `npm run lint:gas` is the companion net
// for the other half (a name declared NOWHERE); this one needs no eslint.
test('H3: no top-level name is declared in two files of the same Apps Script project', function () {
  const projects = [
    ['apps-script/department-dashboard', /\.gs$/],
    ['apps-script/cdr-report', /\.js$/],
    ['apps-script/cdr-import', /\.js$/],
  ];
  const DECL = /^(?:function\s+([A-Za-z_$][\w$]*)|(?:var|let|const)\s+([A-Za-z_$][\w$]*))/gm;
  projects.forEach(function (pr) {
    const dir = path.join(ROOT, pr[0]);
    const seen = {};
    fs.readdirSync(dir).filter(function (f) { return pr[1].test(f); }).sort().forEach(function (f) {
      const src = read(f, dir);
      let m;
      DECL.lastIndex = 0;
      while ((m = DECL.exec(src))) {
        const name = m[1] || m[2];
        (seen[name] = seen[name] || []).push(f);
      }
    });
    const dups = Object.keys(seen).filter(function (n) { return new Set(seen[n]).size > 1; });
    assert.deepEqual(dups, [], pr[0] + ': declared in two files -- the last-loaded file wins silently: '
      + dups.map(function (n) { return n + ' (' + Array.from(new Set(seen[n])).join(', ') + ')'; }).join('; '));
  });
});

// SEC-5 (broad-scan 2026-09-23; owner: nothing embeds the app): every rendered
// page is served with XFrameOptionsMode.DEFAULT. ALLOWALL let any site frame
// the app for a signed-in admin (clickjacking the admin write paths), and the
// Apps Script docs make the developer responsible for clickjacking defence
// under it. Re-enabling it needs an embedding use case + a CLAUDE.md note.
test('SEC-5: every HtmlService page sets XFrameOptionsMode.DEFAULT, never ALLOWALL', function () {
  const files = fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); });
  const allowAll = files.filter(function (f) { return /XFrameOptionsMode\.ALLOWALL/.test(read(f, DASH)); });
  assert.deepEqual(allowAll, [], 'ALLOWALL framing reintroduced in: ' + allowAll.join(', '));
  const codeGs = read('Code.gs', DASH);
  const evals = (codeGs.match(/tmpl\.evaluate\(\)/g) || []).length;
  const defaults = (codeGs.match(/setXFrameOptionsMode\(HtmlService\.XFrameOptionsMode\.DEFAULT\)/g) || []).length;
  assert.ok(evals >= 3, 'expected the three rendered templates in Code.gs');
  assert.equal(defaults, evals, 'each rendered template sets DEFAULT explicitly');
});

// SEC-1 (broad-scan 2026-09-23): every public DQE / QCD report RPC that takes
// a client window routes it through assertReportRangeCap_ (the per-call
// reports keep their own 366-day caps). A new report endpoint must join this
// list or state why it needs no cap.
test('SEC-1: every public DQE/QCD report RPC caps its client window', function () {
  const RPCS = {
    'Data.gs': ['getDepartmentSummary'],
    'IndividualReport.gs': ['getIndividualReport', 'getIndividualReportInit'],
    'IndividualDirect.gs': ['getIndividualDirect'],   // IRD-1
    'InsightsReport.gs': ['getInsightsReport', 'sendInsightsReportEmail'],
    'MissedCallsReport.gs': ['getMissedCallsReport', 'getMissedCallsSlice'],
    'QCDReport.gs': ['getQcdAllDepartments'],
    'QueueReportEmail.gs': ['sendQcdAllDeptEmail'],
    'AgentHome.gs': ['getAgentHome'],
    'AgentDay.gs': ['getAgentDayStrip'],
    'OutboundReport.gs': ['getDeptOutboundSummary', 'getOutboundDirectCallbacks', 'getOutboundDirectRepeats'],
    'DayQuickView.gs': ['getDayQuickView'],   // QV-2: caps its date list; each part re-checks its own day
  };
  const missing = [];
  Object.keys(RPCS).forEach(function (f) {
    const src = read(f, DASH);
    RPCS[f].forEach(function (fn) {
      const at = src.indexOf('\nfunction ' + fn + '(');
      if (at === -1) { missing.push(f + '::' + fn + ' (not found)'); return; }
      const next = src.indexOf('\nfunction ', at + 1);
      const body = src.slice(at, next === -1 ? undefined : next);
      if (body.indexOf('assertReportRangeCap_(') === -1) missing.push(f + '::' + fn);
    });
  });
  assert.deepEqual(missing, [], 'report RPCs without the SEC-1 window cap: ' + missing.join(', '));
});

test('json_agg(X) over a subquery aliased X never selects a COLUMN named X', function () {
  // Postgres resolves a bare name to a COLUMN before a whole-row table
  // reference, so `SELECT json_agg(t) FROM (SELECT ... AS t ...) t` aggregates
  // that column, not the rows. It shipped once (probeOutboundSourceAgreement's
  // talk column was `AS t`): every row arrived as a bare number and the probe
  // read Neon as 0 on every date. Swept across every project's server code.
  const roots = ['department-dashboard', 'cdr-import', 'cdr-report']
    .map(function (d) { return path.join(ROOT, 'apps-script', d); });
  const hits = [];
  let seen = 0;
  roots.forEach(function (dir) {
    fs.readdirSync(dir).filter(function (f) { return /\.(gs|js)$/.test(f); }).forEach(function (f) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      const re = /json_agg\((\w+)\)/g;
      let m;
      while ((m = re.exec(src))) {
        seen++;
        const alias = m[1];
        // The statement body runs to the subquery's closing `) <alias>`.
        const close = new RegExp('\\)\\s*' + alias + '\\b').exec(src.slice(m.index + m[0].length));
        if (!close) continue;
        const body = src.slice(m.index + m[0].length, m.index + m[0].length + close.index);
        if (new RegExp('\\bAS\\s+' + alias + '\\b', 'i').test(body)) {
          hits.push(path.basename(dir) + '/' + f + ': json_agg(' + alias + ') selects a column AS ' + alias);
        }
      }
    });
  });
  assert.ok(seen >= 20, 'the sweep found the json_agg readers (saw ' + seen + ')');
  assert.deepEqual(hits, []);
});

// F38 (broad-scan 2026-10-14): lint-gas allowed every ADVANCED service name
// (Drive, Sheets, Docs, Gmail, ...) and the non-globals Blob / Ui in every
// project, so `Drive.Files.get(...)` passed the net and threw in production --
// no manifest enables Drive. They are now allowed only where a project's
// appsscript.json enables them. Driven against a throwaway repo copy so the
// real projects are untouched.
test('F38: lint-gas rejects an advanced service the project\'s manifest does not enable', { skip: !process.env.LINT_GAS_TEST_REQUIRED
  && (!fs.existsSync(path.join(ROOT, 'node_modules', 'eslint')) || process.platform === 'win32') }, function () {
  const os = require('os');
  const { spawnSync } = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lintgas-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'));
    fs.copyFileSync(path.join(ROOT, 'scripts', 'lint-gas.mjs'), path.join(tmp, 'scripts', 'lint-gas.mjs'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tmp, 'node_modules'), 'dir');
    ['apps-script/department-dashboard', 'apps-script/cdr-report', 'apps-script/cdr-import'].forEach(function (d) {
      fs.mkdirSync(path.join(tmp, d), { recursive: true });
      fs.writeFileSync(path.join(tmp, d, 'appsscript.json'), JSON.stringify({ dependencies: { enabledAdvancedServices: [] } }));
    });
    fs.writeFileSync(path.join(tmp, 'apps-script/cdr-report/a.js'), 'function f() { return SpreadsheetApp.getActive(); }\n');
    fs.writeFileSync(path.join(tmp, 'apps-script/cdr-import/a.js'), 'function g() { return 1; }\n');
    const dash = path.join(tmp, 'apps-script/department-dashboard');
    fs.writeFileSync(path.join(dash, 'a.gs'), 'function h() { return Drive.Files.get("x"); }\nfunction k(b) { return b instanceof Blob; }\n');
    const run = function () {
      const r = spawnSync(process.execPath, [path.join(tmp, 'scripts', 'lint-gas.mjs')], { encoding: 'utf8', env: Object.assign({}, process.env, { CI: '' }) });
      return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
    };
    let r = run();
    assert.equal(r.code, 1, 'an un-enabled advanced service fails the net: ' + r.out);
    assert.match(r.out, /'Drive' is not defined/);
    assert.match(r.out, /'Blob' is not defined/, 'Blob is a class name, never a global');
    // Enable Drive in THAT project's manifest: Drive passes, Blob still does not.
    fs.writeFileSync(path.join(dash, 'appsscript.json'), JSON.stringify({ dependencies: { enabledAdvancedServices: [
      { userSymbol: 'Drive', serviceId: 'drive', version: 'v3' }] } }));
    r = run();
    assert.doesNotMatch(r.out, /'Drive' is not defined/);
    assert.match(r.out, /'Blob' is not defined/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// SB-1..3 (owner 2026-10-28): the split bars label "rang out (N s or longer)"
// from the payload's briefRingSec, falling back to a client copy where the
// payload (the My Department totals, Agent Day) does not carry it. The copy
// must equal the server's line, or the legend names a different threshold
// than the one that bucketed the calls.
test('SB: the client brief-ring fallback equals the server OUTBOUND_BRIEF_RING_SEC_', function () {
  const srv = /var OUTBOUND_BRIEF_RING_SEC_ = (\d+);/.exec(read('OutboundReport.gs', DASH));
  const cli = /var OB_BRIEF_RING_SEC_DEFAULT_ = (\d+);/.exec(read('script-9-inbound-direct.html', DASH));
  assert.ok(srv && cli, 'both constants found');
  assert.equal(cli[1], srv[1]);
});
