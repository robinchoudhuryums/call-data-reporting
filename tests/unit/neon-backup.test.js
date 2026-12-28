'use strict';

// ENG-1 (broad-scan 2026-09-23): the Neon backup's closed-month rule.
//
// The monthly per-call backup (NeonBackup.gs) used to skip a closed month
// forever once its file existed. The last write of a month's file is the
// last Saturday run INSIDE that month, so the days after it (plus the last
// day's next-morning ingest) were never backed up -- and NeonRetention later
// nulls journeys / deletes those rows, which exist nowhere else.
//
// These tests drive the REAL runNeonBackup_ against an in-memory Drive
// folder and a fake Neon connection whose rows are dated per day, across the
// month boundary.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

const h = loadGas({ files: ['Config.gs', 'NeonRetention.gs', 'NeonBackup.gs'] });
const RealDate = Date;

let now = null;          // the fixed "current time" while a run executes
let files = {};          // name -> { content, updated }
let inbound = [];        // inbound_calls call_date ISO strings, one row each
let hashing = false;     // NB-1: answer the md5 probe like Postgres does
let fetches = [];        // NB-1: [from, to] of every row-returning window fetch

function fileObj(name) {
  return {
    getName: function () { return name; },
    getLastUpdated: function () { return new RealDate(files[name].updated); },
    setContent: function (c) { files[name] = { content: c, updated: now }; },
    setTrashed: function () { delete files[name]; },
    getBlob: function () { return { getDataAsString: function () { return files[name].content; } }; },
  };
}
const folder = {
  getId: function () { return 'F'; },
  getFilesByName: function (n) {
    let used = false;
    return {
      hasNext: function () { return !used && (n in files); },
      next: function () { used = true; return fileObj(n); },
    };
  },
  createFile: function (n, c) { files[n] = { content: c, updated: now }; },
  getFiles: function () {
    const ks = Object.keys(files); let i = 0;
    return { hasNext: function () { return i < ks.length; }, next: function () { return fileObj(ks[i++]); } };
  },
};

function mkConn() {
  return {
    prepareStatement: function (sql) {
      const params = [];
      return {
        setString: function (i, v) { params[i - 1] = v; },
        executeQuery: function () {
          let j = '';
          if (/MIN\(call_date\).*FROM inbound_calls/.test(sql)) {
            j = inbound.length ? inbound.slice().sort()[0].slice(0, 7) : null;
          } else if (/MIN\(/.test(sql)) {
            j = null;                                       // other tables empty
          } else if (hashing && /^SELECT md5\(/.test(sql) && /FROM inbound_calls WHERE call_date >= \?/.test(sql)) {
            j = require('crypto').createHash('md5').update(inbound
              .filter(function (d) { return d >= params[0] && d < params[1]; }).sort()
              .map(function (d) { return JSON.stringify({ call_date: d }); }).join('\n'), 'utf8').digest('hex');
          } else if (/FROM inbound_calls WHERE call_date >= \?/.test(sql)) {
            if (!/^SELECT md5\(/.test(sql)) fetches.push([params[0], params[1]]);
            j = inbound.filter(function (d) { return d >= params[0] && d < params[1]; }).sort()
              .map(function (d) { return JSON.stringify({ call_date: d }); }).join('\n');
          } else if (/FROM inbound_calls WHERE call_date > \?/.test(sql)) {
            j = inbound.filter(function (d) { return d > params[0] && d < params[1]; }).sort()
              .map(function (d) { return JSON.stringify({ call_date: d }); }).join('\n');
          }
          let served = false;
          return {
            next: function () { if (served) return false; served = true; return true; },
            getString: function () { return j; },
            close: function () {},
          };
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

function install() {
  files = {}; inbound = []; hashing = false; fetches = [];
  h.state.props = { NEON_BACKUP_FOLDER_ID: 'F' };
  h.ctx.DriveApp = { getFolderById: function () { return folder; }, createFolder: function () { return folder; } };
  h.ctx.getDashboardNeonConn_ = mkConn;
  h.ctx.getConfigSource_ = function () { return 'sheet'; };
}

// Run the real backup "at" 06:00 Central on `iso` (the Saturday trigger hour).
function runAt(iso) {
  now = new RealDate(iso + 'T11:00:00Z').getTime();
  const fixed = now;
  class FakeDate extends RealDate {
    constructor() { if (arguments.length) super(...arguments); else super(fixed); }
    static now() { return fixed; }
  }
  h.ctx.Date = FakeDate;
  try { h.call('runNeonBackup_'); } finally { h.ctx.Date = RealDate; }
  return h.state.props.NEON_BACKUP_LAST_RESULT;
}

function days(from, to) {
  const out = [];
  for (let d = new RealDate(from + 'T12:00:00Z'); d <= new RealDate(to + 'T12:00:00Z'); d = new RealDate(d.getTime() + 864e5)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
function rowsIn(name) {
  if (!files[name]) return [];
  return files[name].content.split('\n').filter(Boolean).map(function (l) { return JSON.parse(l).call_date; });
}

// -- pure decision table -------------------------------------------------

test('ENG-1: nbClosedMonthAction_ decision table', function () {
  const o = { graceDays: 3, journeyDays: 90 };
  // No file yet -> fetch the whole month.
  assert.equal(h.call('nbClosedMonthAction_', '2026-09', { lastUpdatedIso: null }, '2026-10-03', o), 'write');
  // Written in-month (the old freeze point) -> not final, young -> rewrite.
  assert.equal(h.call('nbClosedMonthAction_', '2026-09', { lastUpdatedIso: '2026-09-26' }, '2026-10-03', o), 'rewrite');
  // Written after close but inside the grace window -> still rewrite.
  assert.equal(h.call('nbClosedMonthAction_', '2026-09', { lastUpdatedIso: '2026-10-03' }, '2026-10-10', o), 'rewrite');
  // Written on/after close + grace -> final.
  assert.equal(h.call('nbClosedMonthAction_', '2026-09', { lastUpdatedIso: '2026-10-04' }, '2026-10-10', o), 'skip');
  // Unreadable timestamp ('') is treated as NOT final, never as absent.
  assert.equal(h.call('nbClosedMonthAction_', '2026-09', { lastUpdatedIso: '' }, '2026-10-10', o), 'rewrite');
  // Old non-final month (journeys may be pruned) -> lossless tail, never a rewrite.
  assert.equal(h.call('nbClosedMonthAction_', '2026-03', { lastUpdatedIso: '2026-03-28' }, '2026-09-26', o), 'tail');
  assert.equal(h.call('nbClosedMonthAction_', '2026-03',
    { lastUpdatedIso: '2026-03-28', tailUpdatedIso: '2026-09-26' }, '2026-10-03', o), 'skip');
  // Unknown journey horizon fails toward the lossless tail.
  assert.equal(h.call('nbClosedMonthAction_', '2026-09', { lastUpdatedIso: '2026-09-26' }, '2026-10-03', { graceDays: 3 }), 'tail');
  // A month that STARTED inside the journey horizon's 2-day slack is not young.
  assert.equal(h.call('nbClosedMonthAction_', '2026-07', { lastUpdatedIso: '2026-07-25' }, '2026-09-28', o), 'tail');
  assert.equal(h.call('nbClosedMonthAction_', '2026-07', { lastUpdatedIso: '2026-07-25' }, '2026-09-27', o), 'rewrite');
});

test('ENG-1: nbAddDaysIso_ crosses month/year boundaries', function () {
  assert.equal(h.call('nbAddDaysIso_', '2026-10-01', 3), '2026-10-04');
  assert.equal(h.call('nbAddDaysIso_', '2026-12-30', 3), '2027-01-02');
  assert.equal(h.call('nbAddDaysIso_', '2026-03-01', -1), '2026-02-28');
});

// -- the real run across a month boundary --------------------------------

test('ENG-1: the month after the last in-month Saturday is backed up (was: frozen at 09-26)', function () {
  install();
  inbound = days('2026-09-01', '2026-09-25');          // Sat 09-26 06:00: through Fri's ingest
  runAt('2026-09-26');
  assert.deepEqual(rowsIn('inbound_calls-2026-09.jsonl'), days('2026-09-01', '2026-09-25'));

  inbound = days('2026-09-01', '2026-10-02');          // the tail days + 09-30's 10-01 ingest
  const r1 = runAt('2026-10-03');
  assert.match(r1, /^ok /);
  assert.deepEqual(rowsIn('inbound_calls-2026-09.jsonl'), days('2026-09-01', '2026-09-30'),
    'the first run after close rewrites the closed month in full');

  // A late re-import lands a row for 09-30 after the first post-close run.
  inbound = days('2026-09-01', '2026-10-09').concat(['2026-09-30']);
  runAt('2026-10-10');                                  // 10-03 < 10-04 finalOn -> rewrite once more
  assert.equal(rowsIn('inbound_calls-2026-09.jsonl').filter(function (d) { return d === '2026-09-30'; }).length, 2,
    'the grace window picks up a late re-import');

  inbound.push('2026-09-15');                           // after FINAL, the month is frozen
  const r3 = runAt('2026-10-17');
  assert.match(r3, /inbound_calls ok \(1 month file\(s\) written, 1 closed skipped\)/);
  assert.equal(rowsIn('inbound_calls-2026-09.jsonl').length, 31, 'final month is not rewritten');
});

test('ENG-1: a pre-fix legacy month too old to rewrite gets a tail file, then is final', function () {
  install();
  // March was frozen at its last in-month Saturday (03-28) by the old rule.
  files['inbound_calls-2026-03.jsonl'] = {
    content: days('2026-03-01', '2026-03-27').map(function (d) { return JSON.stringify({ call_date: d }); }).join('\n'),
    updated: new RealDate('2026-03-28T11:00:00Z').getTime(),
  };
  inbound = days('2026-03-01', '2026-09-25');
  const r = runAt('2026-09-26');
  assert.match(r, /closed-month tail\(s\) written/);
  assert.deepEqual(rowsIn('inbound_calls-2026-03.tail.jsonl'), days('2026-03-28', '2026-03-31'),
    'tail = exactly the rows after the frozen file, nothing duplicated');
  assert.equal(rowsIn('inbound_calls-2026-03.jsonl').length, 27, 'the journey-bearing file is never overwritten');

  const before = files['inbound_calls-2026-03.tail.jsonl'].updated;
  runAt('2026-10-03');
  assert.equal(files['inbound_calls-2026-03.tail.jsonl'].updated, before, 'a final tail is not refetched');
});

test('ENG-1: an unreadable last row fails the table loudly instead of guessing a cut-off', function () {
  install();
  files['inbound_calls-2026-03.jsonl'] = { content: 'not json', updated: new RealDate('2026-03-28T11:00:00Z').getTime() };
  inbound = days('2026-03-01', '2026-09-25');
  const r = runAt('2026-09-26');
  assert.match(r, /^FAILED /);
  assert.match(r, /inbound_calls FAILED: tail for 2026-03/);
  assert.ok(!files['inbound_calls-2026-03.tail.jsonl']);
});

test('ENG-1: a full rewrite trashes a stale tail so a restore never duplicates rows', function () {
  install();
  files['inbound_calls-2026-09.jsonl'] = {
    content: JSON.stringify({ call_date: '2026-09-01' }), updated: new RealDate('2026-09-26T11:00:00Z').getTime(),
  };
  files['inbound_calls-2026-09.tail.jsonl'] = { content: '', updated: new RealDate('2026-09-26T11:00:00Z').getTime() };
  inbound = days('2026-09-01', '2026-10-02');
  runAt('2026-10-03');
  assert.ok(!files['inbound_calls-2026-09.tail.jsonl']);
  assert.equal(rowsIn('inbound_calls-2026-09.jsonl').length, 30);
});

// -- Sheets fallback (owner 2026-09-28: Workspace blocks the Drive permission) --

function installSheets() {
  install();
  h.state.props = {};                                    // no folder id, no workbook yet
  h.state.spreadsheetsById = {};
  h.state.createdSpreadsheets.length = 0;
  h.ctx.DriveApp = {
    getFolderById: function () { throw new Error('You do not have permission to call DriveApp.getFolderById.'); },
    createFolder: function () { throw new Error('You do not have permission to call DriveApp.createFolder. Required permissions: https://www.googleapis.com/auth/drive'); },
  };
}
function backupBook() { return h.state.createdSpreadsheets[0]; }
function tabLines(name) {
  const sh = backupBook().getSheetByName(name);
  if (!sh) return [];
  return sh._data.map(function (r) { return r.join(''); }).filter(Boolean);
}

test('Sheets fallback: a Drive-permission block writes the backup to a workbook instead of failing', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-25');
  const r = runAt('2026-09-26');
  assert.match(r, /^ok \| store sheets \(Drive unavailable: You do not have permission to call DriveApp\.createFolder/);
  const ss = backupBook();
  assert.ok(ss, 'the backup workbook was created with the Sheets permission');
  assert.equal(h.state.props.NEON_BACKUP_SS_ID, ss.getId());
  assert.deepEqual(tabLines('inbound_calls-2026-09.jsonl').map(function (l) { return JSON.parse(l).call_date; }),
    days('2026-09-01', '2026-09-25'), 'one JSON line per row, same content the Drive file would hold');
  const tab = ss.getSheetByName('inbound_calls-2026-09.jsonl');
  assert.equal(tab.getMaxRows(), 25, 'trimmed to its rows -- allocated cells count against the cap');
  assert.equal(tab.getMaxColumns(), 1);
  assert.ok(!ss.getSheetByName('Sheet1'), 'the empty default tab is removed');
  assert.ok(ss.getSheetByName('_index'), 'the index records when each file was written');
});

test('Sheets fallback: the closed-month finality rules run unchanged on the index dates', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-25');
  runAt('2026-09-26');
  inbound = days('2026-09-01', '2026-10-02');
  runAt('2026-10-03');                                   // rewrite after close
  assert.equal(tabLines('inbound_calls-2026-09.jsonl').length, 30);
  inbound = days('2026-09-01', '2026-10-09');
  runAt('2026-10-10');                                   // grace window -> final
  inbound.push('2026-09-15');
  const r = runAt('2026-10-17');
  assert.match(r, /inbound_calls ok \(1 month file\(s\) written, 1 closed skipped\)/);
  assert.equal(h.state.createdSpreadsheets.length, 1, 'later runs reuse the same workbook');
});

test('Sheets fallback: a line longer than one cell continues across columns and round-trips', function () {
  installSheets();
  h.call('runNeonBackup_');                               // creates the workbook
  const folder = h.call('nbSheetsFolder_');
  const long = JSON.stringify({ call_date: '2026-09-01', journey: 'x'.repeat(100000) });
  folder.createFile('inbound_calls-2026-08.jsonl', long + '\n' + JSON.stringify({ call_date: '2026-09-02' }));
  const tab = backupBook().getSheetByName('inbound_calls-2026-08.jsonl');
  assert.equal(tab.getMaxColumns(), 3, '100k chars -> 3 cells of <= 45,000');
  const back = folder.getFilesByName('inbound_calls-2026-08.jsonl').next().getBlob().getDataAsString();
  assert.equal(back.split('\n')[0], long, 'read back byte for byte');
  assert.ok(tab._numberFormats && tab._numberFormats.length, 'plain-text formatted before the write (no coercion)');
});

test('restoreNeonBackupFile: previews by default, then inserts ON CONFLICT DO NOTHING from the same store', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-03');
  runAt('2026-09-26');
  h.ctx.assertAdmin_ = function () {};
  h.state.props.NEON_RESTORE_FILE = 'inbound_calls-2026-09';
  const prev = h.call('restoreNeonBackupFile');
  assert.equal(prev.applied, false);
  assert.equal(prev.rows, 3);
  assert.deepEqual(Array.from(prev.files), ['inbound_calls-2026-09.jsonl']);

  const sent = [];
  h.ctx.getDashboardNeonConn_ = function () {
    return {
      prepareStatement: function (sql) {
        return { setString: function (i, v) { sent.push({ sql: sql, v: v }); },
                 executeUpdate: function () { return 3; }, close: function () {} };
      },
      close: function () {},
    };
  };
  h.state.props.NEON_RESTORE_APPLY = 'true';
  const res = h.call('restoreNeonBackupFile');
  assert.equal(res.inserted, 3);
  assert.match(sent[0].sql, /^INSERT INTO inbound_calls SELECT \* FROM json_populate_recordset\(NULL::inbound_calls, \?::json\) ON CONFLICT DO NOTHING$/);
  assert.equal(JSON.parse(sent[0].v).length, 3);
  assert.equal(h.state.props.NEON_RESTORE_FILE, undefined, 'the tool params clear after an applied run');
  assert.equal(h.call('nbRestoreTableFor_', 'escalation_activity-2026-09.jsonl'), 'escalation_activity');
  assert.equal(h.call('nbRestoreTableFor_', 'pg_shadow-2026-09.jsonl'), null, 'allowlisted tables only');
});

// ── BU-1 / BU-2 / BU-3 (broad-scan 2026-10-01) ─────────────────────────────

test('BU-1: an unopenable NEON_BACKUP_SS_ID is a FAILED run -- never a fresh workbook that orphans the history', function () {
  installSheets();
  h.state.props.NEON_BACKUP_SS_ID = 'gone-or-not-mine';   // openById throws for an unknown id
  inbound = days('2026-09-01', '2026-09-03');
  const r = runAt('2026-09-26');
  assert.match(r, /^FAILED: the backup workbook NEON_BACKUP_SS_ID=gone-or-not-mine could not be opened/);
  assert.match(r, /NOT recreating it/);
  assert.equal(h.state.createdSpreadsheets.length, 0, 'pre-BU-1 a new empty workbook was created here');
  assert.equal(h.state.props.NEON_BACKUP_SS_ID, 'gone-or-not-mine', 'the property still points at the history');
  // The retention prune stays held (ENG-2 reads the same outcome).
  assert.match(h.call('neonRetentionBackupGate_', { getProperty: function (k) { return h.state.props[k]; } }, now) || '',
    /did not finish clean/);
  // No id yet: the first run still creates the workbook, as before.
  installSheets();
  inbound = days('2026-09-01', '2026-09-03');
  assert.match(runAt('2026-09-26'), /^ok \|/);
  assert.equal(h.state.createdSpreadsheets.length, 1);
});

// B2/ENG-10 (broad-scan 2026-10-12): the BU-1 rule, for the Drive folder. A
// set NEON_BACKUP_FOLDER_ID that cannot be opened (a transient Drive error, or
// an admin who cannot open the owner's folder) or that sits in the trash used
// to mint a NEW folder and repoint the property -- orphaning the history while
// the run recorded ok and retention kept pruning.
test('B2/ENG-10: an unopenable or trashed backup FOLDER is a FAILED run -- never a new folder, never a silent Sheets switch', function () {
  [['unopenable', function () { throw new Error('Service error: Drive'); }],
   ['trashed', function () { return Object.assign({}, folder, { isTrashed: function () { return true; } }); }]]
    .forEach(function (c) {
      install();
      h.state.spreadsheetsById = {}; h.state.createdSpreadsheets.length = 0;
      let created = 0;
      h.ctx.DriveApp = { getFolderById: c[1], createFolder: function () { created++; return folder; } };
      inbound = days('2026-09-01', '2026-09-03');
      const r = runAt('2026-09-26');
      assert.match(r, /^FAILED: the backup folder NEON_BACKUP_FOLDER_ID=F could not be used/, c[0]);
      assert.match(r, /NOT recreating it/, c[0]);
      assert.equal(created, 0, c[0] + ': pre-ENG-10 a new empty folder was created here');
      assert.equal(h.state.props.NEON_BACKUP_FOLDER_ID, 'F', c[0] + ': the property still points at the history');
      assert.equal(h.state.createdSpreadsheets.length, 0, c[0] + ': no second (Sheets) store is started');
      assert.match(h.call('neonRetentionBackupGate_', { getProperty: function (k) { return h.state.props[k]; } }, now) || '',
        /did not finish clean/, c[0] + ': the retention prune stays held');
    });
  // A restore by an admin who cannot open the folder refuses too, instead of repointing it.
  install();
  h.ctx.DriveApp = { getFolderById: function () { throw new Error('No item with the given ID could be found, or you do not have permission'); },
                     createFolder: function () { throw new Error('must not be called'); } };
  h.ctx.assertAdmin_ = function () {};
  h.state.props.NEON_RESTORE_FILE = 'inbound_calls-2026-09';
  assert.throws(function () { h.call('restoreNeonBackupFile'); }, /NOT recreating it/);
  assert.equal(h.state.props.NEON_BACKUP_FOLDER_ID, 'F');
  // A deliberate switch still works: NEON_BACKUP_STORE=sheets never touches Drive.
  installSheets();
  h.state.props.NEON_BACKUP_FOLDER_ID = 'F';
  h.state.props.NEON_BACKUP_STORE = 'sheets';
  inbound = days('2026-09-01', '2026-09-03');
  assert.match(runAt('2026-09-26'), /^ok \| store sheets \|/);
});

test('BU-2: a workbook past the warn line records WARN, not ok -- Health goes amber and retention holds', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-03');
  const realPct = h.ctx.NB_SHEETS_WARN_PCT_;
  h.ctx.NB_SHEETS_WARN_PCT_ = 0;   // any fill level crosses it
  try {
    const r = runAt('2026-09-26');
    assert.match(r, /^WARN \| store sheets/);
    assert.match(r, /WARNING backup workbook at \d+% of the 10M-cell cap/);
    assert.match(h.call('neonRetentionBackupGate_', { getProperty: function (k) { return h.state.props[k]; } }, now) || '',
      /did not finish clean/, 'pre-BU-2 the `ok` prefix let the per-call prune run');
  } finally { h.ctx.NB_SHEETS_WARN_PCT_ = realPct; }
});

test('BU-3: a run cut at its budget records PARTIAL, writes the NEWEST months first, and the next run finishes', function () {
  install();
  inbound = days('2026-05-01', '2026-09-25');   // five months to seed
  const realBudget = h.ctx.NB_RUN_BUDGET_MS_;
  const realFetch = h.ctx.nbFetchMonthChunks_;
  let clock = new RealDate('2026-09-26T11:00:00Z').getTime();
  class TickDate extends RealDate {
    constructor() { if (arguments.length) super(...arguments); else super(clock); }
    static now() { return clock; }
  }
  h.ctx.NB_RUN_BUDGET_MS_ = 150000;
  h.ctx.nbFetchMonthChunks_ = function () { clock += 60000; return realFetch.apply(null, arguments); };   // a month costs a minute
  h.ctx.Date = TickDate;
  now = clock;
  try {
    h.call('runNeonBackup_');
    const r = h.state.props.NEON_BACKUP_LAST_RESULT;
    assert.match(r, /^PARTIAL \|/);
    assert.match(r, /inbound_calls partial \(3 month file\(s\) written, 0 closed skipped, 2 older month\(s\) not reached -- run budget\)/);
    assert.ok(files['inbound_calls-2026-09.jsonl'] && files['inbound_calls-2026-07.jsonl'], 'the newest months were written');
    assert.ok(!files['inbound_calls-2026-05.jsonl'], 'the oldest are what the budget left');
    assert.match(r, /outbound_calls not reached \(run budget\)/);
  } finally { h.ctx.Date = RealDate; h.ctx.nbFetchMonthChunks_ = realFetch; h.ctx.NB_RUN_BUDGET_MS_ = realBudget; }
  // Next run: closed months already written skip fast, the rest complete.
  h.ctx.NB_RUN_BUDGET_MS_ = 10 * 60 * 1000;
  try {
    const r2 = runAt('2026-09-26');
    assert.match(r2, /^ok \|/);
    assert.ok(files['inbound_calls-2026-05.jsonl'], 'the resumed run reached the oldest month');
  } finally { h.ctx.NB_RUN_BUDGET_MS_ = realBudget; }
});

// F15 (broad-scan 2026-10-14): a Sheets store that holds the history used to
// lose it silently the first run Drive worked -- nbStore_ tried Drive first,
// created a fresh EMPTY folder and switched to it (`ok | store drive`), and a
// restore read only that new folder.
test('F15: once the Sheets workbook holds the history, a working Drive never starts a new empty store', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-25');
  assert.match(runAt('2026-09-26'), /^ok \| store sheets \(Drive unavailable/);   // the first run lands in Sheets
  // Drive starts working (the owner consented to the scope).
  let created = 0;
  h.ctx.DriveApp = { getFolderById: function () { return folder; }, createFolder: function () { created++; return folder; } };
  const r = runAt('2026-10-03');
  assert.match(r, /^ok \| store sheets \|/, 'still the Sheets store');
  assert.equal(created, 0, 'no new Drive folder');
  assert.ok(!h.state.props.NEON_BACKUP_FOLDER_ID, 'the store was not repointed');
  // A deliberate move is still one property.
  h.state.props.NEON_BACKUP_STORE = 'drive';
  assert.match(runAt('2026-10-10'), /^ok \| store drive/);
  assert.equal(created, 1);
});

test('F15: a restore never CREATES a store -- with none set it refuses instead of repointing the backup', function () {
  install();
  h.state.props = { NEON_RESTORE_FILE: 'inbound_calls-2026-09' };
  let created = 0;
  h.ctx.DriveApp = { getFolderById: function () { return folder; }, createFolder: function () { created++; return folder; } };
  h.ctx.assertAdmin_ = function () {};
  const books = h.state.createdSpreadsheets.length;
  assert.throws(function () { h.call('restoreNeonBackupFile'); }, /no backup store exists yet \(NEON_BACKUP_FOLDER_ID is unset\)/);
  assert.equal(created, 0);
  assert.equal(h.state.createdSpreadsheets.length, books, 'no workbook either');
  assert.ok(!h.state.props.NEON_BACKUP_FOLDER_ID);
});

// ── OFB-3 (broad-scan 2026-11-09, Batch 7) ───────────────────────────────────
// A month too big for one file is written as partN files, and part1's date is
// what marks a closed month final. Written 1..N, a failure after part1 froze a
// month with its later parts missing, and every later run said `ok`.
test('OFB-3: a multi-part closed month whose write fails midway is NOT final -- the next run writes it again', function () {
  install();
  const realBudget = h.ctx.NB_FILE_BUDGET_CHARS;
  const realCreate = folder.createFile;
  h.ctx.NB_FILE_BUDGET_CHARS = 200;                    // a month of rows no longer fits one file
  try {
    inbound = days('2026-09-01', '2026-10-09');
    let writes = 0;
    folder.createFile = function (n, c) {
      // The SECOND September part written fails (a Drive service error).
      if (/^inbound_calls-2026-09\.part\d+\.jsonl$/.test(n) && ++writes === 2) throw new Error('Service error: Drive');
      return realCreate(n, c);
    };
    const r1 = runAt('2026-10-10');                    // past the grace day: a full write is final
    assert.match(r1, /^FAILED /);
    assert.match(r1, /inbound_calls FAILED: Service error: Drive/);
    assert.ok(!('inbound_calls-2026-09.part1.jsonl' in files),
      'part1 is the LAST write, so a run that stopped short never stamps the month');

    folder.createFile = realCreate;
    const r2 = runAt('2026-10-17');
    assert.match(r2, /^ok /);
    const parts = Object.keys(files).filter(function (n) { return /^inbound_calls-2026-09\.part\d+\.jsonl$/.test(n); }).sort();
    assert.ok(parts.length >= 2, 'the month is in parts: ' + parts.join(', '));
    const got = [];
    parts.forEach(function (n) { rowsIn(n).forEach(function (d) { got.push(d); }); });
    assert.deepEqual(got.sort(), days('2026-09-01', '2026-09-30'), 'every September row is in the backup');

    // And a complete parts month IS final afterwards (the stamp still works).
    const r3 = runAt('2026-10-24');
    assert.match(r3, /closed skipped/);
  } finally {
    h.ctx.NB_FILE_BUDGET_CHARS = realBudget;
    folder.createFile = realCreate;
  }
});

// -- NB-1: unchanged week windows are not downloaded again ----------------
//
// The weekly run used to re-read the whole current month (and the
// just-closed month during its grace days) from Neon every Saturday. Now it
// asks Neon for each week window's MD5 first and keeps the window's text from
// the existing file when the two agree -- only 32 characters cross the wire.

function lines(ds) { return ds.map(function (d) { return JSON.stringify({ call_date: d }); }).join('\n'); }
const SPEC = { table: 'inbound_calls', dateCol: 'call_date', cast: 'date' };
const BOUNDS = ['2026-12-01', '2026-12-09', '2026-12-17', '2026-12-25', '2027-01-01'];

test('NB-1: nbSplitPriorWindows_ splits a month file at the week boundaries', function () {
  const text = lines(['2026-12-01', '2026-12-08', '2026-12-09', '2026-12-09', '2026-12-24', '2026-12-31']);
  const w = h.call('nbSplitPriorWindows_', text, SPEC, BOUNDS);
  assert.deepEqual(Array.from(w), [
    lines(['2026-12-01', '2026-12-08']),
    lines(['2026-12-09', '2026-12-09']),
    lines(['2026-12-24']),
    lines(['2026-12-31']),
  ]);
  // Gaps split to empty windows, which is what the fetch returns for them.
  assert.deepEqual(Array.from(h.call('nbSplitPriorWindows_', lines(['2026-12-20']), SPEC, BOUNDS)),
    ['', '', lines(['2026-12-20']), '']);
  assert.deepEqual(Array.from(h.call('nbSplitPriorWindows_', '', SPEC, BOUNDS)), ['', '', '', '']);
});

test('NB-1: nbSplitPriorWindows_ refuses text it cannot split with certainty', function () {
  assert.equal(h.call('nbSplitPriorWindows_', null, SPEC, BOUNDS), null);
  assert.equal(h.call('nbSplitPriorWindows_', 'not json', SPEC, BOUNDS), null);
  assert.equal(h.call('nbSplitPriorWindows_', lines(['2026-11-30', '2026-12-02']), SPEC, BOUNDS), null,
    'a row from outside the month');
  assert.equal(h.call('nbSplitPriorWindows_', lines(['2026-12-02']) + '\n\n' + lines(['2026-12-03']), SPEC, BOUNDS), null,
    'a blank line');
  assert.equal(h.call('nbSplitPriorWindows_', JSON.stringify({ call_date: null }), SPEC, BOUNDS), null,
    'a row with no date');
});

test('NB-1: nbMd5Hex_ matches Postgres md5(text) on UTF-8 input', function () {
  const crypto = require('crypto');
  ['', 'abc', '{"caller":"Zoë Ñ — 東京"}'].forEach(function (s) {
    assert.equal(h.call('nbMd5Hex_', s), crypto.createHash('md5').update(s, 'utf8').digest('hex'));
  });
});

test('NB-1: an unchanged current month is rebuilt from the file, byte-identical, with no window re-read', function () {
  install(); hashing = true;
  inbound = days('2026-12-01', '2026-12-04');
  runAt('2026-12-05');
  const before = files['inbound_calls-2026-12.jsonl'].content;
  assert.equal(fetches.length, 4, 'the first run fetches every window (no file yet)');

  fetches = [];
  const r = runAt('2026-12-12');                       // nothing new landed (a quiet week)
  assert.match(r, /^ok /);
  assert.equal(fetches.length, 0, 'every window matched its MD5, so nothing was downloaded');
  assert.equal(files['inbound_calls-2026-12.jsonl'].content, before);
  assert.match(r, /inbound_calls ok \(1 month file\(s\) written, 0 closed skipped, 4 of 4 week window\(s\) unchanged, not re-read\)/);
});

test('NB-1: only the windows that changed are downloaded, and the file equals a full fetch', function () {
  install(); hashing = true;
  inbound = days('2026-12-01', '2026-12-11');
  runAt('2026-12-12');
  fetches = [];
  inbound = days('2026-12-01', '2026-12-18').concat(['2026-12-03']);   // a re-import touched week 1
  const r = runAt('2026-12-19');
  assert.deepEqual(fetches.map(function (f) { return f[0]; }), ['2026-12-01', '2026-12-09', '2026-12-17'],
    'week 1 (re-import), week 2 (12-12..12-16 landed) and week 3 (new) changed; week 4 (empty) did not');
  assert.deepEqual(rowsIn('inbound_calls-2026-12.jsonl'), inbound.slice().sort());
  assert.match(r, /1 of 4 week window\(s\) unchanged, not re-read/);
});

test('NB-1: ENG-1 still holds with reuse on -- the grace rewrite picks up the late days and a late re-import', function () {
  install(); hashing = true;
  inbound = days('2026-09-01', '2026-09-25');
  runAt('2026-09-26');
  inbound = days('2026-09-01', '2026-10-02');
  runAt('2026-10-03');
  assert.deepEqual(rowsIn('inbound_calls-2026-09.jsonl'), days('2026-09-01', '2026-09-30'));
  inbound = days('2026-09-01', '2026-10-09').concat(['2026-09-30']);
  fetches = [];
  runAt('2026-10-10');
  assert.equal(rowsIn('inbound_calls-2026-09.jsonl').filter(function (d) { return d === '2026-09-30'; }).length, 2);
  assert.ok(!fetches.some(function (f) { return f[0] === '2026-09-01' || f[0] === '2026-09-09'; }),
    'September weeks 1-2 were unchanged and not downloaded again');
  inbound.push('2026-09-15');
  runAt('2026-10-17');
  assert.equal(rowsIn('inbound_calls-2026-09.jsonl').length, 31, 'final month is still frozen');
});

test('NB-1: a month written as parts, or a stale/edited file, is never reused blindly', function () {
  install(); hashing = true;
  inbound = days('2026-12-01', '2026-12-04');
  // A file whose text does NOT match what Neon holds (e.g. scrubbed or hand-edited).
  files['inbound_calls-2026-12.jsonl'] = { content: lines(['2026-12-01', '2026-12-02']), updated: 0 };
  runAt('2026-12-05');
  assert.deepEqual(rowsIn('inbound_calls-2026-12.jsonl'), days('2026-12-01', '2026-12-04'),
    'the MD5 mismatch forces the window to be fetched');

  // EGC-2: a month in parts is its parts, joined in order (it used to be left out).
  files = {};
  assert.equal(h.call('nbPriorMonthText_', folder, SPEC, '2026-12'), null, 'no file yet');
  files['inbound_calls-2026-12.part1.jsonl'] = { content: lines(['2026-12-01']), updated: 0 };
  files['inbound_calls-2026-12.part2.jsonl'] = { content: lines(['2026-12-10']), updated: 0 };
  assert.equal(h.call('nbPriorMonthText_', folder, SPEC, '2026-12'), lines(['2026-12-01', '2026-12-10']));
  // escalation_activity (timestamptz) is never compared.
  files['escalation_activity-2026-12.jsonl'] = { content: '{"at":"2026-12-01T10:00:00+00:00"}', updated: 0 };
  assert.equal(h.call('nbPriorMonthText_', folder, { table: 'escalation_activity', dateCol: 'at', cast: 'timestamptz' }, '2026-12'), null);
});

// BO-1 (owner 2026-12-16): a live run spent its whole budget on the earlier
// tables and reported `direct_calls not reached (run budget)` -- direct_calls
// is last, so a busy month starved it every run. A table the previous run did
// not reach (or left partial) now goes first.
test('BO-1: a table the previous run did not reach is backed up FIRST on the next run', function () {
  const specs = ['escalation_activity', 'inbound_calls', 'outbound_calls', 'direct_calls'].map(function (t) { return { table: t }; });
  const order = function (r) { return h.call('nbMonthlyOrder_', specs, r).map(function (s) { return s.table; }); };
  assert.deepEqual(order(''), ['escalation_activity', 'inbound_calls', 'outbound_calls', 'direct_calls']);
  assert.deepEqual(order('ok | store drive | inbound_calls ok (1 month file(s) written, 2 closed skipped) | 9ms'),
    ['escalation_activity', 'inbound_calls', 'outbound_calls', 'direct_calls'], 'a clean run keeps the usual order');
  assert.deepEqual(order('PARTIAL | store sheets | escalations ok (6KB) | outbound_calls ok (4 month file(s) written, 5 closed skipped) '
    + '| direct_calls not reached (run budget) | 351195ms'),
    ['direct_calls', 'escalation_activity', 'inbound_calls', 'outbound_calls']);
  assert.deepEqual(order('PARTIAL | escalation_activity ok (1 month file(s) written, 0 closed skipped) '
    + '| inbound_calls partial (3 month file(s) written, 0 closed skipped, 2 older month(s) not reached -- run budget) '
    + '| outbound_calls not reached (run budget) | direct_calls not reached (run budget)'),
    ['outbound_calls', 'direct_calls', 'inbound_calls', 'escalation_activity'], 'EGC-1: the partial table goes BEHIND the ones it kept waiting');

  // End to end: the run that follows a starved one writes direct_calls before the others.
  install();
  inbound = days('2026-09-01', '2026-09-25');
  h.state.props.NEON_BACKUP_LAST_RESULT = 'PARTIAL | escalation_activity empty | inbound_calls ok (1 month file(s) written) '
    + '| outbound_calls empty | direct_calls not reached (run budget) | 1ms';
  const seen = [];
  const realMin = h.ctx.nbMinMonth_;
  h.ctx.nbMinMonth_ = function (conn, table) { seen.push(table); return realMin.apply(null, arguments); };
  try { runAt('2026-09-26'); } finally { h.ctx.nbMinMonth_ = realMin; }
  assert.deepEqual(seen, ['direct_calls', 'escalation_activity', 'inbound_calls', 'outbound_calls'], 'pre-BO-1 direct_calls was always the last table: ' + seen.join(', '));
});

// RO-1 (owner 2026-12-16): the Sheets workbook filled up ("The document cannot
// be modified. Perhaps it has grown too large?") and every table FAILED, run
// after run, with Drive blocked by policy. A full workbook now rolls over to a
// new one and stays READABLE as an archive layer.
test('RO-1: nbSheetsFullError_ knows the full-workbook errors and nothing else', function () {
  assert.equal(h.call('nbSheetsFullError_', new Error('The document cannot be modified. Perhaps it has grown too large?')), true);
  assert.equal(h.call('nbSheetsFullError_', new Error('This action would increase the number of cells in the workbook above the limit of 10000000 cells.')), true);
  assert.equal(h.call('nbSheetsFullError_', new Error('Service Spreadsheets timed out while accessing document')), false);
  assert.equal(h.call('nbSheetsFullError_', new Error('You do not have permission to access the requested document.')), false);
});

test('RO-1: a full workbook rolls over -- archived months are skipped not re-fetched, shadowed on rewrite, and still restorable', function () {
  installSheets();
  h.state.props.NEON_BACKUP_KEEP = '1';
  inbound = days('2026-08-01', '2026-09-25');
  assert.match(runAt('2026-09-26'), /^ok \| store sheets/);
  const book0 = backupBook();
  assert.ok(book0.getSheetByName('inbound_calls-2026-08.jsonl') && book0.getSheetByName('inbound_calls-2026-09.jsonl'));
  assert.ok(book0.getSheetByName('escalations-2026-09-26.jsonl'));

  // The workbook fills up: Sheets refuses every new tab from now on.
  book0.insertSheet = function () { throw new Error('The document cannot be modified. Perhaps it has grown too large?'); };
  inbound = days('2026-08-01', '2026-10-16');
  fetches = [];
  const r = runAt('2026-10-17');
  assert.match(r, /^ok \| store sheets/, r);
  assert.match(r, /rollover: workbook fake-ss-1 was full \(The document cannot be modified/);
  assert.equal(h.state.createdSpreadsheets.length, 2);
  const book1 = h.state.createdSpreadsheets[1];
  assert.equal(h.state.props.NEON_BACKUP_SS_ID, book1.getId(), 'the new workbook is the store now');
  assert.equal(h.state.props.NEON_BACKUP_SS_ARCHIVE, 'fake-ss-1', 'the full one is kept, newest first');

  // August was final in the archive: skipped, never fetched again.
  assert.match(r, /inbound_calls ok \(2 month file\(s\) written, 1 closed skipped\)/, r);
  assert.ok(!fetches.some(function (w) { return String(w[0]).slice(0, 7) === '2026-08'; }), 'August was not re-read from Neon');
  assert.ok(book0.getSheetByName('inbound_calls-2026-08.jsonl'), 'the archive keeps it');
  assert.ok(!book1.getSheetByName('inbound_calls-2026-08.jsonl'));
  // September (written in-month) was rewritten into the new workbook; the
  // archive's stale copy is gone, so a restore can never mix the two.
  assert.ok(book1.getSheetByName('inbound_calls-2026-09.jsonl') && book1.getSheetByName('inbound_calls-2026-10.jsonl'));
  assert.ok(!book0.getSheetByName('inbound_calls-2026-09.jsonl'));
  // The snapshot trim (KEEP=1) tombstones the archive's old snapshot.
  const store = h.call('nbStore_', { noCreate: true }).folder;
  const names = [];
  const it = store.getFiles();
  while (it.hasNext()) names.push(it.next().getName());
  assert.deepEqual(names.filter(function (n) { return /^escalations-/.test(n); }), ['escalations-2026-10-17.jsonl']);
  assert.ok(names.indexOf('inbound_calls-2026-08.jsonl') >= 0, 'the archived month is part of the store');

  // Restore reads the archived month through the same store.
  h.ctx.assertAdmin_ = function () {};
  h.state.props.NEON_RESTORE_FILE = 'inbound_calls-2026-08';
  const prev = h.call('restoreNeonBackupFile');
  assert.equal(prev.rows, 31);
  assert.deepEqual(Array.from(prev.files), ['inbound_calls-2026-08.jsonl']);

  // A tombstone hides an archived file even when Sheets refuses to delete
  // the archive's tab -- and the store reports the stale tab.
  const realDelete = book0.deleteSheet;
  book0.deleteSheet = function () { throw new Error('The document cannot be modified. Perhaps it has grown too large?'); };
  const st2 = h.call('nbStore_', { noCreate: true }).folder;
  st2.getFilesByName('inbound_calls-2026-08.jsonl').next().setTrashed(true);
  assert.ok(book0.getSheetByName('inbound_calls-2026-08.jsonl'), 'the archive tab could not be deleted');
  assert.equal(st2.getFilesByName('inbound_calls-2026-08.jsonl').hasNext(), false, 'yet the store no longer shows it');
  // SIG-2: found by looking in the workbooks, so any LATER store object sees it too.
  const later = h.call('nbStore_', { noCreate: true }).folder.superseded(function (n) { return /^inbound_calls-/.test(n); });
  assert.deepEqual(Array.from(later).map(function (x) { return [x.tab, x.workbook, x.archived]; }),
    [['inbound_calls-2026-08.jsonl', 'fake-ss-1', true]]);
  assert.equal(h.call('nbStore_', { noCreate: true }).folder.getFilesByName('inbound_calls-2026-08.jsonl').hasNext(), false,
    'the tombstone is stored in the active workbook, so the next run sees it too');
  book0.deleteSheet = realDelete;

  // Next run: no second rollover, the new workbook takes the writes.
  inbound = days('2026-08-01', '2026-10-23');
  const r3 = runAt('2026-10-24');
  assert.match(r3, /^ok \| store sheets/);
  assert.doesNotMatch(r3, /rollover/);
  assert.equal(h.state.createdSpreadsheets.length, 2);
});

test('RO-1: an archived workbook that cannot be opened FAILS the run -- its history is never silently left out', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-03');
  runAt('2026-09-26');
  h.state.props.NEON_BACKUP_SS_ARCHIVE = 'gone-archive';
  h.state.strictOpenById = true;
  try {
    const r = runAt('2026-10-03');
    assert.match(r, /^FAILED: the archived backup workbook gone-archive \(NEON_BACKUP_SS_ARCHIVE\) could not be opened/);
  } finally { h.state.strictOpenById = false; }
});

test('RO-1: a write error that is NOT a full workbook never rolls over', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-03');
  runAt('2026-09-26');
  backupBook().insertSheet = function () { throw new Error('Service Spreadsheets timed out while accessing document'); };
  const r = runAt('2026-10-03');
  assert.match(r, /^FAILED \|/);
  assert.doesNotMatch(r, /rollover/);
  assert.equal(h.state.createdSpreadsheets.length, 1);
  assert.equal(h.state.props.NEON_BACKUP_SS_ARCHIVE, undefined);
});

test('RO-1: a scrub that cannot delete an archived copy says so -- the deleted rows are not silently kept', function () {
  installSheets();
  inbound = days('2026-09-01', '2026-09-03');
  runAt('2026-09-26');
  const book0 = backupBook();
  h.call('nbStore_').folder.createFile('escalation_activity-2026-08.jsonl', '{"escalation_id":"E1"}\n{"escalation_id":"E2"}');
  const full = function () { throw new Error('The document cannot be modified. Perhaps it has grown too large?'); };
  const realInsert = book0.insertSheet, realDelete = book0.deleteSheet;
  book0.insertSheet = full; book0.deleteSheet = full;
  let res;
  try { res = h.call('nbScrubIds_', ['E1'], '2026-10-17'); }
  finally { book0.insertSheet = realInsert; book0.deleteSheet = realDelete; }
  assert.equal(res.ok, false);
  assert.match(res.errors.join(' | '), /sheets: deleted rows remain in an archived workbook \(Sheets refused to delete its tab\): escalation_activity-2026-08\.jsonl/);
  const f = h.call('nbStore_', { noCreate: true }).folder.getFilesByName('escalation_activity-2026-08.jsonl').next();
  assert.equal(f.getBlob().getDataAsString(), '{"escalation_id":"E2"}', 'the store itself reads the scrubbed copy');
  assert.equal(h.state.props.NEON_BACKUP_SS_ARCHIVE, book0.getId(), 'the scrub rolled over too');
});

// SIG-2 (cycle 262, scan F6): the test above is the FIRST pass. The stale list
// lived on the store object, and the "does any id appear" check reads each
// name's live copy only -- so the next pass found everything clean, let the
// ids leave the queue and Health read clean, with the text still archived.
const FULL_ = function () { throw new Error('The document cannot be modified. Perhaps it has grown too large?'); };
function rolledWithStaleTab_() {
  installSheets();
  inbound = days('2026-09-01', '2026-09-03');
  runAt('2026-09-26');
  const book0 = backupBook();
  h.call('nbStore_').folder.createFile('escalation_activity-2026-08.jsonl', '{"escalation_id":"E1"}\n{"escalation_id":"E2"}');
  const real = { insert: book0.insertSheet, del: book0.deleteSheet };
  book0.insertSheet = FULL_; book0.deleteSheet = FULL_;
  h.call('nbScrubIds_', ['E1'], '2026-10-17');   // rolls over; the archive's copy cannot be deleted
  return { book0: book0, real: real };
}

test('SIG-2: an archived copy Sheets will not delete keeps its deleted id queued on EVERY pass, and says which workbook', function () {
  const w = rolledWithStaleTab_();
  assert.match(JSON.stringify(w.book0.getSheetByName('escalation_activity-2026-08.jsonl')._data), /E1/, 'fixture: the text is still in the archive');
  for (let pass = 2; pass <= 4; pass++) {
    const res = h.call('nbScrubIds_', ['E1'], '2026-10-17');
    assert.equal(res.ok, false, 'pass ' + pass + ' (it read clean from the second pass on)');
    assert.match(res.errors.join(' | '), /deleted rows remain in an archived workbook .*escalation_activity-2026-08\.jsonl in workbook fake-ss-1/);
  }
  // Through the queue: the id stays, and Health's row reads what is left.
  h.state.props.NEON_BACKUP_SCRUB_PENDING = JSON.stringify({ ids: ['E1'], since: '2026-10-17T00:00:00Z' });
  const r = h.call('nbScrubPending_');
  assert.equal(r.status, 'pending');
  const q = JSON.parse(h.state.props.NEON_BACKUP_SCRUB_PENDING);
  assert.deepEqual(q.ids, ['E1']);
  assert.match(q.lastError, /in workbook fake-ss-1/);
  // An id that is NOT in the refused tab is not held up by it.
  assert.equal(h.call('nbScrubIds_', ['E9'], '2026-10-17').ok, true);
  // Sheets allows the delete again: the tab goes and the queue drains.
  w.book0.deleteSheet = w.real.del;
  const done = h.call('nbScrubPending_');
  assert.equal(done.status, 'ok');
  assert.equal(h.state.props.NEON_BACKUP_SCRUB_PENDING, undefined);
  assert.equal(w.book0.getSheetByName('escalation_activity-2026-08.jsonl'), null);
});

test('SIG-2: tombstoned, half-written and unindexed copies are swept; live copies and other tables are not touched', function () {
  const w = rolledWithStaleTab_();
  w.book0.deleteSheet = w.real.del; w.book0.insertSheet = w.real.insert;
  const book1 = h.state.createdSpreadsheets[1];
  const put = function (book, name, line) { const sh = book.insertSheet(name); sh.getRange(1, 1, 1, 1).setValues([[line]]); };
  put(w.book0, 'escalations-2026-09-19.jsonl', '{"id":"E1"}');                      // no _index names it
  put(w.book0, 'escalations-2026-09-26.jsonl~writing', '{"id":"E1"}');              // a write stopped before its swap
  put(book1, 'escalation_activity-2026-07.jsonl~writing', '{"escalation_id":"E1"}');
  put(w.book0, 'inbound_calls-2026-07.jsonl~writing', '{"note":"E1"}');             // not an escalation file
  const res = h.call('nbScrubIds_', ['E1'], '2026-10-17');
  assert.deepEqual([res.ok, Array.from(res.errors)], [true, []]);
  const tabs = function (b) { return Array.from(b.getSheets()).map(function (s) { return s.getName(); }); };
  assert.ok(!tabs(w.book0).concat(tabs(book1)).some(function (n) { return /^escalation.*(~writing|2026-09-19)/.test(n); }));
  assert.equal(w.book0.getSheetByName('escalation_activity-2026-08.jsonl'), null, 'the shadowed copy too');
  assert.ok(w.book0.getSheetByName('inbound_calls-2026-07.jsonl~writing'), 'only escalation files are the scrub\'s');
  const live = h.call('nbStore_', { noCreate: true }).folder;
  assert.equal(live.getFilesByName('escalation_activity-2026-08.jsonl').next().getBlob().getDataAsString(), '{"escalation_id":"E2"}');
  assert.ok(live.getFilesByName('escalations-2026-09-26.jsonl').hasNext(), 'the archive\'s LIVE snapshot stays');
});

test('SIG-2: a refused tab that cannot be read either is not assumed clean', function () {
  const w = rolledWithStaleTab_();
  const sh = w.book0.getSheetByName('escalation_activity-2026-08.jsonl');
  sh.getRange = function () { throw new Error('Service Spreadsheets timed out'); };
  const res = h.call('nbScrubIds_', ['E9'], '2026-10-17');
  assert.equal(res.ok, false);
  assert.match(res.errors.join(' | '), /escalation_activity-2026-08\.jsonl in workbook fake-ss-1/);
});

// EGC-1 (cycle 262, scan F15): BO-1 put every table the last run left behind
// first, but back in the USUAL order -- so one table that spends the whole
// budget every run came first again each time.
test('EGC-1: one table that uses the whole budget every run cannot starve the others -- the queue rotates', function () {
  const T = ['escalation_activity', 'inbound_calls', 'outbound_calls', 'direct_calls'];
  const specs = T.map(function (t) { return { table: t }; });
  // `heavy` tables use up a run by themselves; a light one costs nothing.
  const simulate = function (heavy, runs) {
    let last = '';
    const first = {};
    for (let r = 1; r <= runs; r++) {
      const order = Array.from(h.call('nbMonthlyOrder_', specs, last)).map(function (s) { return s.table; });
      let spent = false;
      const segs = order.map(function (t) {
        if (spent) return t + ' not reached (run budget)';
        first[t] = first[t] || r;
        if (heavy.indexOf(t) !== -1) { spent = true; return t + ' partial (1 month file(s) written, 0 closed skipped, 9 older month(s) not reached -- run budget)'; }
        return t + ' ok (1 month file(s) written, 3 closed skipped)';
      });
      last = (spent ? 'PARTIAL' : 'ok') + ' | store sheets | escalations ok (6KB) | ' + segs.join(' | ') + ' | 351195ms';
    }
    return first;
  };
  assert.deepEqual(simulate(['inbound_calls'], 2), { escalation_activity: 1, inbound_calls: 1, outbound_calls: 2, direct_calls: 2 });
  assert.deepEqual(simulate(T, 4), { escalation_activity: 1, inbound_calls: 2, outbound_calls: 3, direct_calls: 4 },
    'even when every table is that big, each is reached within four runs');
  // A record cut at its length cap: the unnamed tables were at the end of the queue.
  const order = function (r) { return Array.from(h.call('nbMonthlyOrder_', specs, r)).map(function (s) { return s.table; }); };
  assert.deepEqual(order('PARTIAL | inbound_calls partial (1 month'), ['escalation_activity', 'outbound_calls', 'direct_calls', 'inbound_calls']);
  assert.deepEqual(order('FAILED: Service error'), T, 'a run that recorded no table keeps the usual order');
  assert.deepEqual(order('ok | outbound_calls skipped (table not created yet)'), T);
});

test('EGC-1: the config tables are backed up before the monthly tables, so a spent budget never costs them', function () {
  install();
  h.ctx.getConfigSource_ = function () { return 'neon'; };
  const realOver = h.ctx.NB_RUN_BUDGET_MS_;
  const realMin = h.ctx.nbMinMonth_;
  let configFilesAtFirstMonthly = null;
  h.ctx.nbMinMonth_ = function () {
    if (!configFilesAtFirstMonthly) configFilesAtFirstMonthly = Object.keys(files).filter(function (n) { return /_config-latest/.test(n); }).sort();
    h.ctx.NB_RUN_BUDGET_MS_ = -1;                      // the first monthly table uses the budget up
    return null;
  };
  let r;
  try { r = runAt('2026-09-26'); } finally { h.ctx.nbMinMonth_ = realMin; h.ctx.NB_RUN_BUDGET_MS_ = realOver; }
  assert.deepEqual(configFilesAtFirstMonthly, ['alert_config-latest.jsonl', 'dept_config-latest.jsonl', 'digest_config-latest.jsonl']);
  assert.match(r, /^PARTIAL \| .*dept_config ok \| alert_config ok \| digest_config ok \| .*direct_calls not reached \(run budget\)/);
});

// EGC-2 (FO-261-24): the heaviest months are the ones written as parts, and
// they were downloaded whole every run.
test('EGC-2: a month in parts is not downloaded again when its windows are unchanged, and is still written part1 last', function () {
  install(); hashing = true;
  const realBudget = h.ctx.NB_FILE_BUDGET_CHARS, realCreate = folder.createFile;
  h.ctx.NB_FILE_BUDGET_CHARS = 200;
  const partNames = function () { return Object.keys(files).filter(function (n) { return /^inbound_calls-2026-12\.part/.test(n); }).sort(); };
  try {
    inbound = days('2026-12-01', '2026-12-18');
    runAt('2026-12-19');
    assert.equal(partNames().length, 3, 'three non-empty weeks');
    fetches = [];
    let r = runAt('2026-12-26');
    assert.equal(fetches.length, 0, 'was: all four windows, every run');
    assert.match(r, /4 of 4 week window\(s\) unchanged, not re-read/);
    // One week changes: only it is fetched, and the parts still add up.
    inbound.push('2026-12-10', '2026-12-29');
    fetches = [];
    const order = [];
    const realWrite = h.ctx.nbWriteFile_;
    h.ctx.nbWriteFile_ = function (f, n, c) { if (/part\d/.test(n)) order.push(/part(\d)/.exec(n)[1]); return realWrite(f, n, c); };
    try { r = runAt('2027-01-02'); } finally { h.ctx.nbWriteFile_ = realWrite; }
    assert.deepEqual(fetches.filter(function (f) { return f[0] < '2027'; }).map(function (f) { return f[0]; }), ['2026-12-09', '2026-12-25']);
    assert.deepEqual(order, ['4', '3', '2', '1'], 'OFB-3: part1 is still the last write');
    const got = [];
    partNames().forEach(function (n) { rowsIn(n).forEach(function (d) { got.push(d); }); });
    assert.deepEqual(got, inbound.slice().sort());
    // Parts left mixed by a run that stopped midway: the MD5 decides, never the file.
    files['inbound_calls-2026-12.part2.jsonl'].content = lines(['2026-12-09']);
    fetches = [];
    runAt('2027-01-03');
    assert.ok(fetches.some(function (f) { return f[0] === '2026-12-09'; }));
  } finally { h.ctx.NB_FILE_BUDGET_CHARS = realBudget; folder.createFile = realCreate; }
});
