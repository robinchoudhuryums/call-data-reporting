'use strict';

// C3: Alert Config + Digest Config readers must produce IDENTICAL parsed
// output whether they read the sheet (default) or the Neon alert_config /
// digest_config tables (CONFIG_SOURCE=neon), and must fall back to the sheet
// when Neon is unreachable. Fake JDBC serves the json_agg payloads.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'NeonRead.gs', 'DeptConfig.gs', 'Alerts.gs', 'Digest.gs'],
});

// Logical config rows.
const ALERT_ROWS = [
  ['CSR', '85', 'extra@x.com, two@x.com', 'TRUE', 'note', '2026-12-25'],
  ['Sales', '90', '', 'FALSE', '', ''],
];
const DIGEST_ROWS = [
  ['m@x.com', 'CSR', 'daily', 'TRUE', 'n', 'summary'],
  ['m2@x.com', 'Sales', 'weekly', 'FALSE', '', 'insights'],
];

function rsFor(json) {
  let c = false;
  return { next: function () { if (c) return false; c = true; return true; },
           getString: function () { return json; }, close: function () {} };
}
function fakeConn() {
  return {
    createStatement: function () {
      return {
        execute: function () { return true; },   // CREATE TABLE
        executeQuery: function (sql) {
          if (sql.indexOf('FROM alert_config') !== -1) {
            return rsFor(JSON.stringify(ALERT_ROWS.map(function (r) {
              return { department: r[0], threshold: r[1], extra_recipients: r[2],
                       active: r[3] !== 'FALSE', notes: r[4], skip_dates: r[5] };
            })));
          }
          if (sql.indexOf('FROM digest_config') !== -1) {
            return rsFor(JSON.stringify(DIGEST_ROWS.map(function (r) {
              return { email: r[0], department: r[1], cadence: r[2],
                       active: r[3] !== 'FALSE', notes: r[4], format: r[5] };
            })));
          }
          throw new Error('Unexpected SQL: ' + sql);
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

function installSheet() {
  h.state.props.SPREADSHEET_ID = 'fake';
  delete h.state.props.CONFIG_SOURCE;
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'Alert Config': [['Department', 'Threshold %', 'Extra Recipients', 'Active', 'Notes', 'Skip Dates']].concat(ALERT_ROWS),
      'Digest Config': [['Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format']].concat(DIGEST_ROWS),
    },
  });
}
function installNeon(conn) {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.props.CONFIG_SOURCE = 'neon';
  h.ctx.getDashboardNeonConn_ = conn;
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {} });   // no sheets -> proves Neon read
}

const J = function (x) { return JSON.stringify(x); };

test('Alert Config: Neon read matches the sheet read', function () {
  installSheet();
  const fromSheet = h.call('readAlertConfig_');
  installNeon(fakeConn);
  const fromNeon = h.call('readAlertConfig_');
  assert.equal(J(fromNeon), J(fromSheet));
  assert.equal(fromNeon.length, 2);
});

test('Digest Config: Neon read matches the sheet read', function () {
  installSheet();
  const fromSheet = h.call('readDigestConfig_');
  installNeon(fakeConn);
  const fromNeon = h.call('readDigestConfig_');
  assert.equal(J(fromNeon), J(fromSheet));
  assert.equal(fromNeon.length, 2);
});

test('CONFIG_SOURCE=neon but unreachable -> Alert/Digest fall back to the sheet', function () {
  installSheet();                       // sheet has the data
  h.state.props.CONFIG_SOURCE = 'neon';
  h.ctx.getDashboardNeonConn_ = function () { return null; };   // unreachable
  assert.equal(h.call('readAlertConfig_').length, 2);
  assert.equal(h.call('readDigestConfig_').length, 2);
});

// -- F-5: the parity gates must read Neon DIRECTLY and fail loudly ----------
// The old compare flipped the live CONFIG_SOURCE property and read through
// the flag-aware readers, whose sheet fallback meant a Neon outage compared
// the sheet against itself and reported PARITY CLEAN -- a false green light
// to flip CONFIG_SOURCE against an empty/stale table.

function asAdmin() {
  h.state.userEmail = 'admin@x.com';
  h.state.props.ADMIN_EMAILS = 'admin@x.com';
}

test('F-5: compare gates report parity clean when Neon really matches the sheet', function () {
  installSheet();                        // sheet has the data
  asAdmin();
  h.ctx.getDashboardNeonConn_ = fakeConn;   // Neon serves the SAME rows
  const a = h.call('compareAlertConfigSources');
  assert.equal(a.clean, true);
  assert.equal(a.error, undefined);
  const d = h.call('compareDigestConfigSources');
  assert.equal(d.clean, true);
});

test('F-5: Neon unreachable -> compare gates return clean:false + error (never a false PARITY CLEAN)', function () {
  installSheet();                        // sheet has the data
  asAdmin();
  h.ctx.getDashboardNeonConn_ = function () { return null; };   // outage
  const a = h.call('compareAlertConfigSources');
  assert.equal(a.clean, false);
  assert.match(a.error, /Neon unreachable/);
  const d = h.call('compareDigestConfigSources');
  assert.equal(d.clean, false);
  assert.match(d.error, /Neon unreachable/);
  // And the live CONFIG_SOURCE property is never touched by a compare.
  assert.equal(h.state.props.CONFIG_SOURCE, undefined);
});

// F42 (broad-scan 2026-10-14): the gates built key->row maps that kept the
// LAST row of a duplicated key, while the live readers serve the FIRST
// (OPS-9 / O-4). A hand-edited sheet with two CSR rows, whose LAST one is
// what the backfill's upserts left in Neon, compared last-vs-last and printed
// PARITY CLEAN -- and the flip silently changed CSR's threshold.
test('F42: a duplicated sheet key fails the gate by name (never a last-vs-last PARITY CLEAN)', function () {
  installSheet();
  asAdmin();
  const dupAlerts = ALERT_ROWS.concat([['csr', '70', '', 'TRUE', '', '']]);   // OPS-9's key is case-folded
  const dupDigests = DIGEST_ROWS.concat([['M@x.com', 'CSR', 'weekly', 'TRUE', '', 'summary']]);
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Alert Config': [['Department', 'Threshold %', 'Extra Recipients', 'Active', 'Notes', 'Skip Dates']].concat(dupAlerts),
    'Digest Config': [['Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format']].concat(dupDigests),
  } });
  // Neon holds what an in-order upsert of the sheet leaves: the LAST row per key.
  const lastWins = function (rows, keyOf) {
    const m = {};
    rows.forEach(function (r) { m[keyOf(r)] = r; });
    return Object.keys(m).map(function (k) { return m[k]; });
  };
  h.ctx.getDashboardNeonConn_ = function () {
    return { close: function () {}, createStatement: function () {
      return { close: function () {}, execute: function () { return true; }, executeQuery: function (sql) {
        if (sql.indexOf('FROM alert_config') !== -1) {
          return rsFor(JSON.stringify(lastWins(dupAlerts, function (r) { return r[0].toLowerCase(); }).map(function (r) {
            return { department: r[0], threshold: r[1], extra_recipients: r[2], active: r[3] !== 'FALSE', notes: r[4], skip_dates: r[5] };
          })));
        }
        return rsFor(JSON.stringify(lastWins(dupDigests, function (r) { return r[0].toLowerCase() + '|' + r[1]; }).map(function (r) {
          return { email: r[0], department: r[1], cadence: r[2], active: r[3] !== 'FALSE', notes: r[4], format: r[5] };
        })));
      } };
    } };
  };
  const a = h.call('compareAlertConfigSources');
  assert.equal(a.clean, false, 'a duplicated dept is never parity');
  assert.deepEqual(Array.from(a.duplicates), ['csr (sheet x2)']);
  const d = h.call('compareDigestConfigSources');
  assert.equal(d.clean, false);
  assert.deepEqual(Array.from(d.duplicates), ['m@x.com|CSR (sheet x2)']);
});

test('F42: a clean verdict counts what it compared', function () {
  installSheet();
  asAdmin();
  h.ctx.getDashboardNeonConn_ = fakeConn;
  const a = h.call('compareAlertConfigSources');
  assert.equal(a.clean, true);
  assert.equal(a.compared, 2);
  assert.deepEqual(Array.from(a.duplicates), []);
  assert.equal(h.call('compareDigestConfigSources').compared, 2);
});

// ── EGC-7 (cycle 262, scan F61): one row per address / department in Neon ────
// The primary keys are exact-case; the editor lower-cases an address, the
// backfill kept the sheet's case. The first edit of a backfilled "Bob@x.com"
// made a second row, and the old one could stay the live one.
/** A table that keeps rows like Postgres: exact-case primary key, both statements. */
function tableConn(rows, table) {
  const isDigest = table === 'digest_config';
  return function () {
    return {
      createStatement: function () { return { execute: function () { return true; }, close: function () {} }; },
      prepareStatement: function (sql) {
        const p = {};
        return {
          setString: function (i, v) { p[i] = v; }, setBoolean: function (i, v) { p[i] = v; }, close: function () {},
          executeUpdate: function () {
            if (sql.indexOf('INSERT INTO ' + table) === 0) {
              const rec = isDigest ? { email: p[1], department: p[2], active: p[4] } : { department: p[1], threshold: p[2], active: p[4] };
              const at = rows.findIndex(function (r) { return r.department === rec.department && (!isDigest || r.email === rec.email); });
              if (at === -1) rows.push(rec); else rows[at] = rec;
              return 1;
            }
            const gone = isDigest
              ? (assert.match(sql, /^DELETE FROM digest_config WHERE lower\(email\)=\? AND department=\? AND email<>\?$/),
                 function (r) { return r.email.toLowerCase() === p[1] && r.department === p[2] && r.email !== p[3]; })
              : (assert.match(sql, /^DELETE FROM alert_config WHERE lower\(department\)=lower\(\?\) AND department<>\?$/),
                 function (r) { return r.department.toLowerCase() === p[1].toLowerCase() && r.department !== p[2]; });
            for (let i = rows.length - 1; i >= 0; i--) if (gone(rows[i])) rows.splice(i, 1);
            return 0;
          },
        };
      },
      close: function () {},
    };
  };
}

test('EGC-7: a digest address is stored lower-case by every writer, and an edit retires the mixed-case row', function () {
  const rows = [{ email: 'Bob@X.com', department: 'CSR', active: true }, { email: 'bob@x.com', department: 'Sales', active: true }];
  h.ctx.getDashboardNeonConn_ = tableConn(rows, 'digest_config');
  h.call('neonUpsertDigestConfigRow_', { email: 'bob@x.com', department: 'CSR', cadence: 'daily', active: false });
  assert.deepEqual(rows, [{ email: 'bob@x.com', department: 'Sales', active: true }, { email: 'bob@x.com', department: 'CSR', active: false }],
    'the deactivation is the only CSR row; the Sales one is untouched');
  // The backfill: lower-case keys, FIRST row of a duplicated one (what the live reader honours).
  rows.length = 0;
  installSheet();
  h.state.userEmail = 'admin@x.com'; h.state.props.ADMIN_EMAILS = 'admin@x.com';
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Digest Config': [['Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format'],
    ['Ann@X.com', 'CSR', 'daily', 'TRUE', '', ''], ['ann@x.com', 'CSR', 'daily', 'FALSE', '', ''], ['Ann@X.com', 'Sales', 'daily', 'TRUE', '', '']] } });
  h.ctx.getDashboardNeonConn_ = tableConn(rows, 'digest_config');
  assert.equal(h.call('backfillDigestConfigToNeon').upserted, 2);
  assert.deepEqual(rows, [{ email: 'ann@x.com', department: 'CSR', active: true }, { email: 'ann@x.com', department: 'Sales', active: true }]);
});

test('EGC-7: a pair already in the table reads its lower-case row first; the alert rules get the same one-row rule', function () {
  const fs = require('node:fs'), path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'Digest.gs'), 'utf8');
  assert.match(src, /json_agg\(t ORDER BY lower\(t\.email\), t\.department, \(t\.email = lower\(t\.email\)\) DESC\)/);
  const rows = [{ department: 'csr', threshold: '50', active: true }, { department: 'Sales', threshold: '90', active: true }];
  h.ctx.getDashboardNeonConn_ = tableConn(rows, 'alert_config');
  h.call('neonUpsertAlertConfigRow_', { department: 'CSR', thresholdRaw: '92', active: true });
  assert.deepEqual(rows.map(function (r) { return r.department + ' ' + r.threshold; }), ['Sales 90', 'CSR 92']);
  rows.length = 0;
  installSheet();
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Alert Config': [['Department', 'Threshold %', 'Extra Recipients', 'Active', 'Notes', 'Skip Dates'],
    ['CSR', '92', '', 'TRUE', '', ''], ['csr', '50', '', 'TRUE', '', '']] } });
  h.ctx.getDashboardNeonConn_ = tableConn(rows, 'alert_config');
  assert.equal(h.call('backfillAlertConfigToNeon').upserted, 1);
  assert.deepEqual(rows.map(function (r) { return r.department + ' ' + r.threshold; }), ['CSR 92'], 'the first row, as the alert run reads it');
});
