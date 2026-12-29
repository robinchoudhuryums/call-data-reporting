'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

// Caller Lookup (dashboard) -- the cross-project hash parity is the load-
// bearing contract: the dashboard's normalize+hash must produce the exact
// caller_hash the import pipeline wrote, or every lookup silently returns
// zero matches.
const dash = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'NeonRetention.gs', 'CallerLookup.gs'],   // G4: NeonRetention for the journey horizon
});
const imp = loadGas({ project: 'cdr-import', files: ['neonWrite.js'] });

function installAdmin() {
  dash.state.userEmail = 'admin@x.com';
  dash.state.props.ADMIN_EMAILS = 'admin@x.com';
  dash.state.props.SPREADSHEET_ID = 'fake';
  dash.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'DO NOT EDIT!': rosterGrid({ Alpha: ['Anna, 201'] }) },
  });
  dash.state.cache.clear();
}

test('caller lookup: hash parity with the import pipeline (cdrHashPhone_)', function () {
  const secret = 'test-secret';
  const normalized = '+12145550123';
  const fromDash = dash.call('callerLookupHashPhone_', normalized, secret);
  const fromImport = imp.call('cdrHashPhone_', normalized, secret);
  const groundTruth = crypto.createHmac('sha256', secret).update(normalized, 'utf8').digest('hex');
  assert.equal(fromDash, groundTruth, 'dashboard hash matches node-crypto HMAC');
  assert.equal(fromImport, groundTruth, 'pipeline hash matches node-crypto HMAC');
  assert.equal(fromDash, fromImport, 'cross-project parity');
});

test('caller lookup: input validation + range cap', function () {
  installAdmin();
  dash.state.props.HMAC_SECRET = 's';
  assert.throws(function () {
    dash.call('getCallerLookup', { phone: '555', from: '2026-06-01', to: '2026-06-02' });
  }, /10-15 digits/);
  assert.throws(function () {
    dash.call('getCallerLookup', { phone: '(214) 555-0123', from: 'junk', to: '2026-06-02' });
  }, /YYYY-MM-DD/);
  assert.throws(function () {
    dash.call('getCallerLookup', { phone: '(214) 555-0123', from: '2026-06-05', to: '2026-06-02' });
  }, /on or before/);
  assert.throws(function () {
    dash.call('getCallerLookup', { phone: '(214) 555-0123', from: '2024-01-01', to: '2026-06-02' });
  }, /capped/);
});

test('caller lookup: admin-only at the server boundary', function () {
  installAdmin();
  dash.state.userEmail = 'manager@x.com';   // not in ADMIN_EMAILS
  assert.throws(function () {
    dash.call('getCallerLookup', { phone: '(214) 555-0123', from: '2026-06-01', to: '2026-06-02' });
  }, /admin-only/);
});

test('caller lookup: missing HMAC_SECRET -> configured=false (no throw)', function () {
  installAdmin();
  delete dash.state.props.HMAC_SECRET;
  const out = dash.call('getCallerLookup',
    { phone: '(214) 555-0123', from: '2026-06-01', to: '2026-06-02' });
  assert.equal(out.meta.available, false);
  assert.equal(out.meta.configured, false);
  assert.equal(out.calls.length, 0);
});

test('caller lookup: Neon unavailable -> available=false (no throw)', function () {
  installAdmin();
  dash.state.props.HMAC_SECRET = 's';
  // NeonRead.gs is not loaded -> getDashboardNeonConn_ is undefined ->
  // the typeof guard returns null conn -> graceful unavailable shape.
  const out = dash.call('getCallerLookup',
    { phone: '(214) 555-0123', from: '2026-06-01', to: '2026-06-02' });
  assert.equal(out.meta.available, false);
  assert.equal(out.meta.configured, true);
});

test('caller lookup: row shaping parses journey + strips nothing it needs', function () {
  const shaped = dash.call('callerLookupShapeCall_', {
    call_date: '2026-06-04', call_start: '10:36:07', call_id: '668970',
    disposition: 'abandoned', abandon_stage: 'queue', abandoned_on_hold: false,
    hold_seconds: 0, wait_seconds: 137, entry_queue: 'A_Q_Intake',
    final_queue: 'A_Q_Intake', final_dept: null, num_queues: 1, num_transfers: 0,
    dial_in_number: '19722281820', insurer: 'Acme Health',
    journey: JSON.stringify([{ t: '10:36:07', name: 'Introduction - New', kind: 'leg', secs: 18 }]),
  });
  assert.equal(shaped.callDate, '2026-06-04');
  assert.equal(shaped.callStart, '10:36:07');
  assert.equal(shaped.insurer, 'Acme Health');
  assert.equal(shaped.waitSeconds, 137);
  assert.ok(Array.isArray(shaped.journey) && shaped.journey.length === 1);
  assert.equal(shaped.journey[0].name, 'Introduction - New');

  // Pre-extension row (no journey column) -> journey null, summary fields intact.
  const legacy = dash.call('callerLookupShapeCall_', {
    call_date: '2026-05-01', disposition: 'answered', num_queues: 2, num_transfers: 1,
    entry_queue: 'A_Q_Sales', final_queue: 'A_Q_CSR',
  });
  assert.equal(legacy.journey, null);
  assert.equal(legacy.entryQueue, 'A_Q_Sales');
  assert.equal(legacy.numTransfers, 1);
});

test('caller lookup: 10-digit entry also tries the +1-prefixed form', function () {
  const c10 = dash.call('callerLookupHashCandidates_', '2145550123');
  assert.equal(c10.length, 2);
  assert.equal(c10[0], '+2145550123');
  assert.equal(c10[1], '+12145550123');   // matches the CDR's stored form
  const c11 = dash.call('callerLookupHashCandidates_', '12145550123');
  assert.equal(c11.length, 1);
  assert.equal(c11[0], '+12145550123');
});

// ---- Option B: outbound + day-level history sections -------------------------

test('caller lookup: outbound row shaping (journey parse, connected/talk/ring)', function () {
  const shaped = dash.call('callerLookupShapeOutbound_', {
    call_date: '2026-07-22', call_start: '09:00:00', call_id: '900001',
    agent_name: 'Maria G', agent_ext: '214', department: 'CSR',
    connected: true, talk_seconds: 192, ring_seconds: 12, attempts: 1,
    journey: JSON.stringify([{ t: '09:00:00', name: '(external number)', kind: 'answer', talk: 192 }]),
  });
  assert.equal(shaped.callDate, '2026-07-22');
  assert.equal(shaped.agentName, 'Maria G');
  assert.equal(shaped.department, 'CSR');
  assert.equal(shaped.connected, true);
  assert.equal(shaped.talkSeconds, 192);
  assert.equal(shaped.ringSeconds, 12);
  assert.ok(Array.isArray(shaped.journey) && shaped.journey.length === 1);

  const noAnswer = dash.call('callerLookupShapeOutbound_', {
    call_date: '2026-07-22', call_id: '900002', connected: false, ring_seconds: 35,
  });
  assert.equal(noAnswer.connected, false);
  assert.equal(noAnswer.talkSeconds, 0);
  assert.equal(noAnswer.ringSeconds, 35);
  assert.equal(noAnswer.journey, null);
});

test('caller lookup: history folding — one entry per (date, agent); total is a superset, never summed', function () {
  const folded = dash.call('callerLookupShapeHistory_', [
    { call_date: '2026-07-03', department: 'CSR', agent_name: 'Maria G',
      list_type: 'ob_ext_list_total', duration_sec: 240, occurrences: 2 },
    { call_date: '2026-07-03', department: 'CSR', agent_name: 'Maria G',
      list_type: 'ob_ext_list_answered', duration_sec: 240, occurrences: 1 },
    { call_date: '2026-07-03', department: 'CSR', agent_name: 'Maria G',
      list_type: 'ob_ext_list_missed', duration_sec: 0, occurrences: 1 },
    { call_date: '2026-07-05', department: 'Sales', agent_name: 'Bob R',
      list_type: 'ob_ext_list_total', duration_sec: 60, occurrences: 1 },
  ]);
  assert.equal(folded.length, 2);
  const maria = folded[0];
  assert.equal(maria.callDate, '2026-07-03');
  assert.equal(maria.dialed, 2);          // from the TOTAL list only
  assert.equal(maria.answered, 1);
  assert.equal(maria.missed, 1);
  assert.equal(maria.talkSeconds, 240);   // from the ANSWERED list's duration
  assert.equal(folded[1].agentName, 'Bob R');
  assert.equal(folded[1].dialed, 1);
});

test('caller lookup: a failing outbound/history query degrades that section only (inbound intact)', function () {
  installAdmin();
  dash.state.props.HMAC_SECRET = 's';
  // Fake conn: the inbound query succeeds with one call; the outbound +
  // history queries throw (e.g. outbound_calls not created yet -- dashboard
  // deployed ahead of cdr-import).
  dash.ctx.getDashboardNeonConn_ = function () {
    return {
      prepareStatement: function (sql) {
        if (/outbound_calls|call_history_phones/.test(sql)) {
          throw new Error('relation "outbound_calls" does not exist');
        }
        return {
          setString: function () {},
          executeQuery: function () {
            let used = false;
            return {
              next: function () { if (used) return false; used = true; return true; },
              getString: function () {
                return JSON.stringify([{ call_date: '2026-06-04', call_id: '1', disposition: 'answered' }]);
              },
              close: function () {},
            };
          },
          close: function () {},
        };
      },
      close: function () {},
    };
  };
  const out = dash.call('getCallerLookup',
    { phone: '(214) 555-0123', from: '2026-06-01', to: '2026-06-05' });
  assert.equal(out.meta.available, true);
  assert.equal(out.calls.length, 1, 'inbound results survive');
  assert.equal(out.meta.outboundAvailable, false);
  assert.equal(out.meta.historyAvailable, false);
  assert.equal(out.outboundCalls.length, 0);
  assert.equal(out.outboundHistory.length, 0);
  delete dash.ctx.getDashboardNeonConn_;
});

// RC-5 (broad-scan 2026-11-24, scan F12): the day-level history reads only the
// dates before the outbound capture, and says when its row cap still bites.
test('RC-5: the earlier-outbound history reads pre-capture dates only and flags its cap', function () {
  installAdmin();
  dash.state.props.HMAC_SECRET = 's';
  const seen = [];
  const histRows = [];
  for (let i = 0; i < 1001; i++) {
    histRows.push({ call_date: '2025-' + String(1 + (i % 12)).padStart(2, '0') + '-10', department: 'CSR',
      agent_name: 'A' + i, list_type: 'ob_ext_list_total', duration_sec: 0, occurrences: 1 });
  }
  histRows.sort(function (a, b) { return a.call_date < b.call_date ? -1 : 1; });
  dash.ctx.getDashboardNeonConn_ = function () {
    return {
      prepareStatement: function (sql) {
        const binds = [];
        seen.push({ sql: sql, binds: binds });
        return {
          setString: function (i, v) { binds[i] = v; }, setQueryTimeout: queryTimeout(),
          executeQuery: function () {
            let used = false;
            return {
              next: function () { if (used) return false; used = true; return true; },
              getString: function (k) {
                if (/MIN\(call_date\)::text AS s FROM outbound_calls/.test(sql)) return '2026-07-10';
                if (/call_history_phones/.test(sql)) return JSON.stringify(histRows);
                return '[]';
              },
              close: function () {},
            };
          },
          close: function () {},
        };
      },
      close: function () {},
    };
  };
  try {
    const out = JSON.parse(JSON.stringify(dash.call('getCallerLookup', { phone: '(214) 555-0123', from: '2025-11-01', to: '2026-10-31' })));
    const h = seen.find(function (x) { return /call_history_phones/.test(x.sql); });
    assert.match(h.sql, /AND d\.call_date < \?::date ORDER BY d\.call_date DESC LIMIT 1001/);
    assert.equal(h.binds[h.binds.length - 1], '2026-07-10', 'stops before the capture began');
    assert.equal(out.meta.historyBefore, '2026-07-10');
    assert.equal(out.meta.historyTruncated, true, 'one row past the cap says the cap bit');
  } finally { delete dash.ctx.getDashboardNeonConn_; }
  const client = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'script-10-escalations.html'), 'utf8');
  assert.match(client, /if \(meta\.historyTruncated\) \{/);
});

// ── NEON-DOWN SHEET FALLBACK ───────────────────────────────────────────────
// Both export tabs carry the HMAC hash the lookup keys on (Inbound col 4,
// Outbound col 3), so the communication history survives an outage with no
// raw number stored anywhere. The day-level "Earlier outbound activity"
// section genuinely cannot fall back (no sheet primary) and must report
// itself unavailable rather than imply the caller had no earlier activity.

function clFakeTab(rows, width) {
  return {
    getLastRow: function () { return rows.length + 1; },
    getMaxColumns: function () { return width; },
    getLastColumn: function () { return width; },
    getRange: function (row, col, numRows, numCols) {
      const out = [];
      for (let i = 0; i < numRows; i++) {
        const src = rows[row - 2 + i] || [];
        const line = [];
        for (let c = 0; c < numCols; c++) {
          const v = src[col - 1 + c];
          line.push(v == null ? '' : String(v));
        }
        out.push(line);
      }
      return { getDisplayValues: function () { return out; } };
    },
  };
}

function clInstallFallback(opts) {
  opts = opts || {};
  installAdmin();
  dash.state.props.HMAC_SECRET = 'test-secret';
  dash.ctx.getDashboardNeonConn_ = function () { return opts.conn || null; };
  dash.ctx.logReportUsage_ = function () {};
  dash.ctx.ncCellDateIso_ = function (v) {
    const s = String(v == null ? '' : v).trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
  };
  dash.ctx.openSpreadsheet_ = function () {
    return {
      getSheetByName: function (n) {
        if (n === 'Inbound Calls') return opts.noIb ? null : clFakeTab(opts.ibRows || [], 22);
        if (n === 'Outbound Calls') return opts.noOb ? null : clFakeTab(opts.obRows || [], 12);
        return null;
      },
    };
  };
}

test('caller lookup fallback: reconstructs both sections from the export tabs by hash', function () {
  const hash = dash.call('callerLookupHashPhone_', '+12145550123', 'test-secret');
  const ib = new Array(22).fill('');
  ib[0] = '2026-08-10'; ib[1] = 'i1'; ib[2] = 'Acme Health'; ib[3] = hash;
  ib[5] = 'abandoned'; ib[10] = 'A_Q_CSR'; ib[15] = '08:00:00';
  const other = new Array(22).fill('');
  other[0] = '2026-08-10'; other[1] = 'i2'; other[3] = 'someone-else-hash'; other[5] = 'answered';
  const ob = new Array(12).fill('');
  ob[0] = '2026-08-11'; ob[1] = 'o1'; ob[2] = hash; ob[3] = 'Ann'; ob[6] = 'TRUE';
  ob[7] = '45'; ob[9] = '1'; ob[10] = '09:00:00';

  clInstallFallback({ ibRows: [ib, other], obRows: [ob] });
  const res = dash.call('getCallerLookup',
    { phone: '2145550123', from: '2026-08-01', to: '2026-08-31' });

  assert.equal(res.meta.available, true, 'the lookup still answers during an outage');
  assert.equal(res.meta.fallbackSource, 'sheet');
  assert.equal(res.meta.matches, 1, 'only the entered number\'s calls, matched by hash');
  assert.equal(res.calls[0].callId, 'i1');
  assert.equal(res.calls[0].insurer, 'Acme Health', 'the insurer label rides the tab');
  assert.equal(res.meta.outboundAvailable, true);
  assert.equal(res.meta.outboundMatches, 1);
  assert.equal(res.outboundCalls[0].callId, 'o1');
  assert.equal(res.outboundCalls[0].connected, true);
  // The day-level section has no sheet primary: unavailable, not empty-truthy.
  assert.equal(res.meta.historyAvailable, false);
  // PHI: no hash is ever echoed back to the client.
  assert.ok(JSON.stringify(res).indexOf(hash) === -1, 'the hash never leaves the server');
});

test('caller lookup fallback: a missing Outbound tab degrades only that section', function () {
  const hash = dash.call('callerLookupHashPhone_', '+12145550123', 'test-secret');
  const ib = new Array(22).fill('');
  ib[0] = '2026-08-10'; ib[1] = 'i1'; ib[3] = hash; ib[5] = 'abandoned'; ib[15] = '08:00:00';
  clInstallFallback({ ibRows: [ib], noOb: true });
  const res = dash.call('getCallerLookup',
    { phone: '2145550123', from: '2026-08-01', to: '2026-08-31' });
  assert.equal(res.meta.available, true);
  assert.equal(res.meta.matches, 1, 'inbound still answers');
  assert.equal(res.meta.outboundAvailable, false, 'the outbound section says so');
});

test('F34: a missing Inbound tab says inbound is UNAVAILABLE, never "no inbound calls"', function () {
  const hash = dash.call('callerLookupHashPhone_', '+12145550123', 'test-secret');
  const ob = new Array(12).fill('');
  ob[0] = '2026-08-11'; ob[1] = 'o1'; ob[2] = hash; ob[3] = 'Ann'; ob[6] = 'TRUE'; ob[9] = '1'; ob[10] = '09:00:00';
  clInstallFallback({ noIb: true, obRows: [ob] });
  const res = dash.call('getCallerLookup',
    { phone: '2145550123', from: '2026-08-01', to: '2026-08-31' });
  assert.equal(res.meta.available, true, 'the outbound half still answers');
  assert.equal(res.meta.inboundAvailable, false, 'the inbound half says it could not be read');
  assert.equal(res.meta.outboundMatches, 1);
  // ...and with the tab present the flag is true even when nothing matched.
  const other = new Array(22).fill('');
  other[0] = '2026-08-10'; other[1] = 'i9'; other[3] = 'someone-else-hash'; other[5] = 'answered';
  clInstallFallback({ ibRows: [other], obRows: [ob] });
  assert.equal(dash.call('getCallerLookup', { phone: '2145550123', from: '2026-08-01', to: '2026-08-31' })
    .meta.inboundAvailable, true);
  // The client words both states (script-10): empty-state hint, results title, note.
  const cl = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script',
    'department-dashboard', 'script-10-escalations.html'), 'utf8');
  const render = cl.slice(cl.indexOf('function clRenderResults_('), cl.indexOf('function clHistoryHtml_('));
  assert.match(render, /const inboundUnknown = meta\.inboundAvailable === false;/);
  assert.match(render, /: inboundUnknown\s*\? 'No outbound calls to this number/);
  assert.match(render, /parts\.push\(inboundUnknown \? 'inbound unavailable'/);
  assert.match(render, /if \(inboundUnknown && !recordsGone\) html \+= '<div class="ds-note">' \+ escapeHtml\(inboundUnknownNote\)/);
});

test('caller lookup fallback: no export tabs at all stays honestly unavailable', function () {
  clInstallFallback({ noIb: true, noOb: true });
  const res = dash.call('getCallerLookup',
    { phone: '2145550123', from: '2026-08-01', to: '2026-08-31' });
  assert.equal(res.meta.available, false, 'never a false "no history found"');
});

// QF-1 (owner 2026-10-28): a journey stored before the capture fix lists the
// queue's first ring ahead of the queue; both display shapers put it right.
test('QF-1: the shapers list a queue before its same-second first ring', function () {
  const stored = JSON.stringify([
    { t: '11:17:15', name: 'Website Normal Call Menu', kind: 'leg', secs: 22 },
    { t: '11:17:37', name: 'Adrian (Ankit) Sharma', kind: 'leg', missed: true, secs: 10 },
    { t: '11:17:37', name: 'A_Q_Sales', kind: 'queue', secs: 27 },
    { t: '11:17:47', name: 'Alex (Abhijeet) Gujral', kind: 'leg', missed: true, secs: 10 },
  ]);
  const want = ['Website Normal Call Menu', 'A_Q_Sales', 'Adrian (Ankit) Sharma', 'Alex (Abhijeet) Gujral'];
  const inb = dash.call('callerLookupShapeCall_', { call_id: 'c1', journey: stored });
  const ob = dash.call('callerLookupShapeOutbound_', { call_id: 'o1', journey: stored });
  assert.deepEqual(JSON.parse(JSON.stringify(inb.journey.map((e) => e.name))), want);
  assert.deepEqual(JSON.parse(JSON.stringify(ob.journey.map((e) => e.name))), want);
});

// QF-1: the rule lives twice (capture + display, two projects); pin that the
// two copies give the same order on the same input.
test('QF-1: the capture and display copies of the queue-first rule agree', function () {
  const cap = loadGas({ project: 'cdr-import', files: ['inboundCalls.js'] });
  const ev = (t, name, kind) => ({ t: t, name: name, kind: kind || 'leg' });
  const input = [ev('09:00:00', 'IVR'), ev('09:00:04', 'Ann'), ev('09:00:04', 'A_Q_Sales', 'queue'),
    ev('09:00:04', 'Bob'), ev('09:00:04', 'A_Q_Two', 'queue'), ev('09:00:09', 'Cal', 'answer'),
    ev('09:00:09', 'A_Q_CSR', 'queue', true), ev('09:00:12', 'Dee')];
  const a = JSON.stringify(cap.call('icQueueFirstWithinSecond_', input));
  const b = JSON.stringify(dash.call('clQueueFirstWithinSecond_', input));
  assert.equal(a, b);
});

// G4 (cycle 261 E2): a call older than the journey horizon has no stored path,
// so its card falls back to entry -> final. The lookup says where that starts.
test('G4: the lookup names the journey horizon when its window reaches before it, and only then', function () {
  installAdmin();
  dash.state.props.HMAC_SECRET = 's';
  dash.ctx.getDashboardNeonConn_ = function () { return null; };   // the disclosure does not depend on the read
  try {
    dash.state.props.NEON_RETENTION_ENABLED = 'true';   // default 90-day journeys
    const held = dash.call('neonJourneyHeldFromIso_', null);
    assert.match(held, /^\d{4}-\d{2}-\d{2}$/);
    // Counted back from the horizon: a fixed date passes the lookup's range cap one day (STH-7).
    const early = new Date(Date.parse(held + 'T12:00:00Z') - 60 * 86400000).toISOString().slice(0, 10);
    const before = JSON.parse(JSON.stringify(dash.call('getCallerLookup', { phone: '2145550123', from: early, to: held })));
    assert.equal(before.meta.journeyHeldFrom, held);
    const inside = JSON.parse(JSON.stringify(dash.call('getCallerLookup', { phone: '2145550123', from: held, to: held })));
    assert.equal(inside.meta.journeyHeldFrom, undefined, 'a window inside the horizon says nothing');
    delete dash.state.props.NEON_RETENTION_ENABLED;   // no prune armed or run: nothing was cleared
    const unarmed = JSON.parse(JSON.stringify(dash.call('getCallerLookup', { phone: '2145550123', from: early, to: held })));
    assert.equal(unarmed.meta.journeyHeldFrom, undefined);
  } finally { delete dash.ctx.getDashboardNeonConn_; delete dash.state.props.NEON_RETENTION_ENABLED; }
  const client = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'script-10-escalations.html'), 'utf8');
  assert.match(client, /if \(meta\.journeyHeldFrom\) \{\s*html \+= '<div class="ds-note cl-journey-horizon">Call paths are kept for a limited time: calls before '/);
});

// ── CLR-1 / CLR-2 (owner report 2026-12-23) ─────────────────────────────────
// With Neon over its quota the lookup answered from tab copies that had
// frozen weeks earlier, and showed that as the caller's whole history: the
// last contact read "weeks ago" for a number called two days before. Two
// rules are pinned here:
//   CLR-1  every result says how far the call records reach, and that the
//          newest entry is the last contact ON RECORD;
//   CLR-2  a date with a raw Call_Legs tab and no per-call row is searched in
//          the raw tab -- without ever returning a number, a caller's name or
//          a call id, and without repeating a call the records already list.
const fs2 = require('fs');
const path2 = require('path');
const DASH_DIR = path2.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const NUM = '2145550123';
const plainCl = function (v) { return JSON.parse(JSON.stringify(v)); };

function clientFn(name) {
  const text = fs2.readFileSync(path2.join(DASH_DIR, 'script-10-escalations.html'), 'utf8');
  const start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' is missing');
  const open = text.indexOf('{', start);
  let depth = 0, end = -1;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  // eslint-disable-next-line no-new-func
  return new Function('neonWhy_', 'return (' + text.slice(start, end) + ');')(neonWhyFn_());
}
// SIG-8: the shared "why did this come from a copy" phrase (script-1-core).
function neonWhyFn_() {
  const text = fs2.readFileSync(path2.join(DASH_DIR, 'script-1-core.html'), 'utf8');
  const start = text.indexOf('function neonWhy_(');
  // eslint-disable-next-line no-new-func
  return new Function('return (' + text.slice(start, text.indexOf('\n  }\n', start) + 4) + ');')();
}

// One raw leg, 26 columns wide (cdr-import's IC_COL positions).
function rawLeg(o) {
  const r = new Array(26).fill('');
  r[0] = o.id; r[2] = o.start || ''; r[5] = o.dir || ''; r[6] = o.talk || '0:00:00';
  r[8] = o.caller || ''; r[9] = o.callerName || ''; r[10] = o.callee || ''; r[11] = o.calleeName || '';
  r[14] = o.parent || 'N/A'; r[25] = o.answered ? 'Answered' : '';
  return r;
}
const RAW_HDR = new Array(26).fill('hdr');

// A Neon connection that answers the three sections and the coverage read.
function covConn(o) {
  o = o || {};
  const log = [];
  return {
    log: log,
    prepareStatement: function (sql) {
      const binds = [];
      const isCov = /SELECT \(SELECT max\(call_date\)::text FROM (inbound_calls|outbound_calls)\)/.exec(sql);
      return {
        setString: function (i, v) { binds[i - 1] = v; },
        setQueryTimeout: queryTimeout(),
        executeQuery: function () {
          let used = false;
          let cols;
          if (isCov) {
            log.push('coverage ' + isCov[1] + ' ' + binds.join('..'));
            if (o.covThrows) throw new Error('canceling statement due to statement timeout');
            const k = isCov[1] === 'inbound_calls' ? 'in' : 'out';
            cols = { m: o[k + 'Through'] === undefined ? null : o[k + 'Through'], s: o[k + 'From'] || null, j: JSON.stringify(o[k + 'Dates'] || []) };
          } else if (/MIN\(call_date\)/.test(sql)) cols = { s: o.captureStart || null };
          else if (/FROM inbound_calls c/.test(sql)) cols = { j: JSON.stringify(o.inbound || []) };
          else if (/FROM outbound_calls o/.test(sql)) cols = { j: JSON.stringify(o.outbound || []) };
          else cols = { j: '[]' };
          return { next: function () { if (used) return false; used = true; return true; },
                   getString: function (c) { return cols[c]; }, close: function () {} };
        },
        close: function () {},
      };
    },
    close: function () {},
  };
}

function clWorld(o) {
  o = o || {};
  clInstallFallback({ conn: o.conn || null, noIb: o.noIb, noOb: o.noOb, ibRows: o.ibRows, obRows: o.obRows });
  dash.ctx.sheetScanDqeDateBounds_ = function () { return { min: '2025-01-01', max: o.dataThrough || '2026-08-31', rows: 9 }; };
  const reads = [];
  if (o.tabs) {
    const sheets = {};
    Object.keys(o.tabs).forEach(function (iso) { sheets['Call_Legs_' + iso] = [RAW_HDR].concat(o.tabs[iso]); });
    sheets.Notes = [['x']];
    const ss = makeFakeSpreadsheet({ sheets: sheets });
    ss.getSheets().forEach(function (sh) {
      const real = sh.getRange;
      sh.getRange = function (r, c, nr, nc) { reads.push(sh.getName() + ':' + c + '+' + nc); return real.apply(sh, arguments); };
    });
    dash.ctx.cbwOpenImport_ = function () { return ss; };
  } else {
    dash.ctx.cbwOpenImport_ = function () { return null; };
  }
  return { reads: reads };
}
const lookup = function (from, to) { return plainCl(dash.call('getCallerLookup', { phone: NUM, from: from, to: to })); };

test('CLR-1: the coverage rule -- records are behind when they stop before the newest imported day, capped at the range asked for', function () {
  const m = function (cov, to, data, avail) { return plainCl(dash.call('clCoverageMeta_', cov, to, data, avail || {})); };
  let r = m({ inboundThrough: '2026-08-31', outboundThrough: '2026-08-31' }, '2026-08-31', '2026-08-31');
  assert.deepEqual(r.recordsThrough, { inbound: '2026-08-31', outbound: '2026-08-31' });
  assert.equal(r.recordsBehind, null, 'current');
  r = m({ inboundThrough: '2026-08-10', outboundThrough: '2026-08-12' }, '2026-08-31', '2026-08-28');
  assert.deepEqual(r.recordsBehind, { from: '2026-08-11', to: '2026-08-28' }, 'the EARLIER table sets the gap; it ends at the newest imported day');
  r = m({ inboundThrough: '2026-08-10', outboundThrough: '2026-08-10' }, '2026-08-05', '2026-08-28');
  assert.equal(r.recordsBehind, null, 'the range asked for ends before the records do: nothing is missing from it');
  r = m({ inboundThrough: '2026-08-10', outboundThrough: '2026-08-10' }, '2026-08-20', '2026-08-28');
  assert.deepEqual(r.recordsBehind, { from: '2026-08-11', to: '2026-08-20' }, 'capped at the range asked for');
  r = m({ inboundThrough: null, outboundThrough: null }, '2026-08-20', '2026-08-28');
  assert.deepEqual(r.recordsBehind, { from: null, to: '2026-08-20' }, 'no record at all');
  // A table that is unavailable has its own note; it is not also read as "behind".
  r = m({ inboundThrough: '2026-08-28', outboundThrough: null }, '2026-08-28', '2026-08-28', { outbound: false });
  assert.equal(r.recordsBehind, null);
  assert.equal(dash.call('clIsoShift_', '2026-12-31', 1), '2027-01-01');
});

test('CLR-1: a live lookup says how far the records reach -- and that they are behind when Neon stopped receiving days', function () {
  const conn = covConn({ inbound: [{ call_date: '2026-08-10', call_id: 'i1', disposition: 'answered', call_start: '07:00:00' }],
    inThrough: '2026-08-10', outThrough: '2026-08-10' });
  clWorld({ conn: conn, dataThrough: '2026-08-28' });
  // The newest imported day is the DQE SHEET's. Under DQE_READ_SOURCE=neon the
  // cached getter answers with Neon's own newest date -- here as stale as the
  // per-call tables -- and comparing Neon with itself would find nothing behind.
  const realLatest = dash.ctx.getLatestDataDate;
  dash.ctx.getLatestDataDate = function () { return '2026-08-10'; };
  let res;
  try { res = lookup('2026-08-01', '2026-08-31'); } finally { dash.ctx.getLatestDataDate = realLatest; }
  assert.equal(res.calls.length, 1);
  assert.equal(res.meta.fallbackSource, undefined, 'Neon answered: this is not the fallback');
  assert.deepEqual(res.meta.recordsThrough, { inbound: '2026-08-10', outbound: '2026-08-10' });
  assert.deepEqual(res.meta.recordsBehind, { from: '2026-08-11', to: '2026-08-28' },
    'the reply no longer reads as the whole history');
  assert.equal(res.meta.dataThrough, '2026-08-28');
  assert.deepEqual(Object.keys(res).sort(), ['calls', 'meta', 'outboundCalls', 'outboundHistory', 'rawCalls']);

  clWorld({ conn: covConn({ inThrough: '2026-08-28', outThrough: '2026-08-28' }), dataThrough: '2026-08-28' });
  assert.equal(lookup('2026-08-01', '2026-08-31').meta.recordsBehind, null, 'current records carry no warning');

  // The coverage read failing is "unknown", never "nothing on file": no raw search, and the gap is still said.
  const w = clWorld({ conn: covConn({ covThrows: true }), dataThrough: '2026-08-28', tabs: { '2026-08-27': [] } });
  const unk = lookup('2026-08-01', '2026-08-31');
  assert.deepEqual(unk.meta.recordsThrough, { inbound: null, outbound: null });
  assert.deepEqual(unk.meta.raw.dates, [], 'coverage unknown: the raw tab is not searched, so nothing can be listed twice');
  assert.deepEqual(w.reads, []);
});

test('CLR-1: the sheet fallback reports the tab copies\' own reach', function () {
  const hash = dash.call('callerLookupHashPhone_', '+1' + NUM, 'test-secret');
  const ib = new Array(22).fill(''); ib[0] = '2026-08-05'; ib[1] = 'i1'; ib[3] = hash; ib[5] = 'answered';
  const ob = new Array(12).fill(''); ob[0] = '2026-08-07'; ob[1] = 'o1'; ob[2] = hash; ob[3] = 'Ann'; ob[6] = 'TRUE'; ob[10] = '09:00:00';
  clWorld({ ibRows: [ib], obRows: [ob], dataThrough: '2026-08-28' });
  const res = lookup('2026-08-01', '2026-08-31');
  assert.equal(res.meta.fallbackSource, 'sheet');
  assert.equal(res.meta.fallbackThrough, '2026-08-05');
  assert.deepEqual(res.meta.recordsThrough, { inbound: '2026-08-05', outbound: '2026-08-07' });
  assert.deepEqual(res.meta.recordsBehind, { from: '2026-08-06', to: '2026-08-28' });
  assert.equal(res.meta.raw.reason, 'not-configured', 'no CDR_IMPORT_SS_ID: said, not silent');
});

test('CLR-2: the raw reading of a tab -- direction from the first leg that names the number, answered only with talk, staff names only', function () {
  const forms = dash.call('clRawDigitForms_', NUM);
  assert.deepEqual(Object.keys(plainCl(forms)).sort(), ['1' + NUM, NUM].sort());
  assert.deepEqual(Object.keys(plainCl(dash.call('clRawDigitForms_', '1' + NUM))).sort(), ['1' + NUM, NUM].sort());
  const P = '+1' + NUM;
  const rows = [
    // A: inbound, through a queue (answered, zero talk -- not a person), then answered by an agent.
    rawLeg({ id: 'A', start: '08/20/2026 7:00:00', dir: 'Incoming', caller: P, callerName: 'PATIENT NAME', callee: 'CallQueue (103)', calleeName: 'A_Q_CSR', answered: true }),
    rawLeg({ id: 'A2', parent: 'A', start: '08/20/2026 7:00:30', dir: 'Incoming', caller: P, callerName: 'PATIENT NAME', callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:03:10' }),
    // B: inbound, nobody picked up.
    rawLeg({ id: 'B', start: '08/20/2026 9:15:00', dir: 'Incoming', caller: P, callee: 'CallQueue (103)', calleeName: 'A_Q_CSR', answered: true }),
    // C: an agent dialled the number and it was answered.
    rawLeg({ id: 'C', start: '08/20/2026 10:00:00', dir: 'Outgoing', caller: '202', callerName: 'Bob Agent', callee: P, calleeName: 'PATIENT NAME', answered: true, talk: '0:01:05' }),
    // D: placed, then handed to a colleague -- the later legs show the number as the CALLER.
    rawLeg({ id: 'D', start: '08/20/2026 11:00:00', dir: 'Outgoing', caller: '202', callerName: 'Bob Agent', callee: P, answered: true, talk: '0:00:40' }),
    rawLeg({ id: 'D2', parent: 'D', start: '08/20/2026 11:01:00', dir: 'Incoming', caller: P, callee: '203', calleeName: 'Cal Agent', answered: true, talk: '0:02:00' }),
    // E: someone else's call entirely.
    rawLeg({ id: 'E', start: '08/20/2026 12:00:00', dir: 'Incoming', caller: '+19995550000', callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' }),
    // F: a recording leg 8x8 marks Incoming is not a caller (NX-2).
    rawLeg({ id: 'F', start: '08/20/2026 13:00:00', dir: 'Incoming', caller: P, callee: 'CallRecording 8x8', answered: true, talk: '0:05:00' }),
    // G: an Internal leg that merely mentions the number is neither direction.
    rawLeg({ id: 'G', start: '08/20/2026 14:00:00', dir: 'Internal', caller: '201', callee: P }),
  ];
  const both = function () { return { inbound: true, outbound: true }; };
  const all = plainCl(dash.call('clRawCallsFromGrid_', rows, forms, '2026-08-20', both));
  assert.deepEqual(all.map(function (c) { return [c.callStart, c.dir, c.answered, c.talkSeconds, c.people.join('+'), c.legs]; }), [
    ['07:00:00', 'in', true, 190, 'Anna Agent', 2],
    ['09:15:00', 'in', false, 0, '', 1],
    ['10:00:00', 'out', true, 65, 'Bob Agent', 1],
    ['11:00:00', 'out', true, 120, 'Cal Agent+Bob Agent', 2],
  ], 'a queue\'s zero-talk "Answered" is not a pick-up; a placed-and-handed-over call is still a call TO the number');
  // Only the direction the records lack is read.
  assert.deepEqual(plainCl(dash.call('clRawCallsFromGrid_', rows, forms, '2026-08-20', function () { return { inbound: true, outbound: false }; })).map(function (c) { return c.dir; }), ['in', 'in']);
  assert.deepEqual(plainCl(dash.call('clRawCallsFromGrid_', rows, forms, '2026-08-20', function () { return { inbound: false, outbound: true }; })).map(function (c) { return c.dir; }), ['out', 'out']);
  assert.deepEqual(plainCl(dash.call('clRawCallsFromGrid_', rows, forms, '2026-08-20', function () { return null; })), [], 'not known which records exist: nothing is listed');
  // A call is judged and labelled by the day it HAPPENED, not the tab it sits in.
  const stray = [rawLeg({ id: 'S', start: '08/19/2026 14:50:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' }),
                 rawLeg({ id: 'T', start: '08/20/2026 7:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' }),
                 rawLeg({ id: 'U', start: 'unreadable', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' })];
  const asked = [];
  const byDay = plainCl(dash.call('clRawCallsFromGrid_', stray, forms, '2026-08-20', function (iso) { asked.push(iso); return iso === '2026-08-19' ? { inbound: false, outbound: false } : { inbound: true, outbound: true }; }));
  assert.deepEqual(asked, ['2026-08-19', '2026-08-20', '2026-08-20'], 'a leg with no readable start falls back to the tab\'s date');
  assert.deepEqual(byDay.map(function (c) { return [c.callDate, c.callStart]; }), [['2026-08-20', null], ['2026-08-20', '07:00:00']],
    'the 08-19 call is already a record, so it is not read from the 08-20 tab');
  assert.deepEqual(plainCl(dash.call('clRawCallsFromGrid_', stray, forms, '2026-08-20', both)).map(function (c) { return [c.callDate, c.callStart]; }),
    [['2026-08-19', '14:50:00'], ['2026-08-20', null], ['2026-08-20', '07:00:00']], 'and when it is read, it carries its own day');
  assert.equal(dash.call('clRawDate_', '8/5/2026 7:05:09'), '2026-08-05');
  assert.equal(dash.call('clRawDate_', ''), null);
  // Nothing in a raw call is a number, a caller's name or a call id.
  const json = JSON.stringify(all);
  assert.doesNotMatch(json, /\d{7,}/, 'no phone number');
  assert.doesNotMatch(json, /PATIENT/, 'a name beside an outside number is the caller\'s own');
  assert.deepEqual(Object.keys(all[0]).sort(), ['answered', 'callDate', 'callStart', 'dir', 'legs', 'people', 'talkSeconds']);
  // The two cell parsers.
  assert.equal(dash.call('clRawStart_', '8/5/2026 7:05:09'), '07:05:09');
  assert.equal(dash.call('clRawStart_', 'nonsense'), null);
  assert.deepEqual([dash.call('clRawSeconds_', '1:02:03'), dash.call('clRawSeconds_', '02:03'), dash.call('clRawSeconds_', ''), dash.call('clRawSeconds_', 'x:1')], [3723, 123, 0, 0]);
});

test('CLR-2: the raw column map and time reading are the capture\'s own (cdr-import IC_COL, icParseTs_)', function () {
  const cap = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'inboundCalls.js'] });
  const mine = plainCl(dash.ctx.CL_RAW_COL_), theirs = plainCl(cap.ctx.IC_COL);
  Object.keys(mine).forEach(function (k) { assert.equal(mine[k], theirs[k], k + ' sits where the capture reads it'); });
  assert.ok(dash.ctx.CL_RAW_WIDTH_ > Math.max.apply(null, Object.keys(mine).map(function (k) { return mine[k]; })));
  ['8/5/2026 7:05:09', '12/31/2026 23:59:59', '1/1/2026 0:00:00'].forEach(function (cell) {
    assert.equal(dash.call('clRawStart_', cell), cap.call('icIsoTime_', cap.call('icParseTs_', cell)), cell);
    assert.equal(dash.call('clRawDate_', cell), cap.call('icIsoDate_', cap.call('icParseTs_', cell)), cell);
  });
});

test('CLR-3: workdays absent from the MIDDLE of the records are named -- a current newest date does not mean complete', function () {
  const set = function (list) { const o = {}; list.forEach(function (d) { o[d] = true; }); return o; };
  const m = function (cov, avail, days) { return plainCl(dash.call('clCoverageMeta_', cov, '2026-12-28', '2026-12-28', avail || {}, days)); };
  const days = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-28'];
  const cov = { inboundThrough: '2026-12-28', outboundThrough: '2026-12-28', inboundFrom: '2026-12-01', outboundFrom: '2026-12-15',
    inboundDates: set(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-28']), outboundDates: set(['2026-12-15', '2026-12-17', '2026-12-28']) };
  let r = m(cov, null, days);
  assert.equal(r.recordsBehind, null, 'the tail test alone calls this current');
  assert.deepEqual(r.recordsMissing, ['2026-12-16', '2026-12-17', '2026-12-18'],
    'outbound only, inbound only, both; 12-14 is before outbound began, so it is not missing');
  assert.deepEqual(r.recordsFrom, { inbound: '2026-12-01', outbound: '2026-12-15' });
  assert.deepEqual(m(cov, { outbound: false }, days).recordsMissing, ['2026-12-17', '2026-12-18'], 'an unavailable table has its own note');
  assert.deepEqual(m(cov, null, null).recordsMissing, [], 'the imported days could not be read: nothing is claimed');
  assert.deepEqual(m(Object.assign({}, cov, { inboundDates: null, outboundDates: null }), null, days).recordsMissing, [], 'nor when the coverage is unknown');
  // A day recordsBehind already names is not said twice.
  r = m(Object.assign({}, cov, { outboundThrough: '2026-12-17' }), null, days);
  assert.deepEqual([r.recordsBehind.from, r.recordsMissing], ['2026-12-18', ['2026-12-16', '2026-12-17']]);

  // Which days were imported: the DQE SHEET's own dates, workdays only.
  const { dqeRow, dqeSheet } = require('../harness/fixtures');
  const realOpen = dash.ctx.openSpreadsheet_, realHol = dash.ctx.isCompanyHoliday_;
  dash.ctx.openSpreadsheet_ = function () {
    return makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': dqeSheet(['2026-12-11', '2026-12-17', '2026-12-17', '2026-12-19', '2026-12-25', '2026-12-28', '2026-12-29']
      .map(function (d) { return dqeRow({ date: d, agent: 'Anna', ext: '201', rung: 1, missed: 0, answered: 1 }); })) } });
  };
  dash.ctx.isCompanyHoliday_ = function (iso) { return iso === '2026-12-25'; };
  try {
    assert.deepEqual(plainCl(dash.call('clImportedWorkdays_', '2026-12-12', '2026-12-28')), ['2026-12-17', '2026-12-28'],
      'inside the range, once each, no Saturday and no holiday');
    dash.ctx.openSpreadsheet_ = function () { throw new Error('timed out'); };
    assert.equal(dash.call('clImportedWorkdays_', '2026-12-12', '2026-12-28'), null);
  } finally { dash.ctx.openSpreadsheet_ = realOpen; dash.ctx.isCompanyHoliday_ = realHol; }

  // End to end, live and from the tab copies.
  const realDays = dash.ctx.clImportedWorkdays_;
  dash.ctx.clImportedWorkdays_ = function () { return ['2026-08-10', '2026-08-11', '2026-08-12']; };
  try {
    clWorld({ conn: covConn({ inThrough: '2026-08-12', outThrough: '2026-08-12', inFrom: '2026-03-18', outFrom: '2026-03-18',
      inDates: ['2026-08-10', '2026-08-12'], outDates: ['2026-08-10', '2026-08-12'] }), dataThrough: '2026-08-12' });
    let res = lookup('2026-08-01', '2026-08-31');
    assert.deepEqual([res.meta.recordsBehind, res.meta.recordsMissing], [null, ['2026-08-11']]);
    const hash = dash.call('callerLookupHashPhone_', '+1' + NUM, 'test-secret');
    const row = function (w, d) { const x = new Array(w).fill(''); x[0] = d; x[1] = 'i' + d; x[w === 22 ? 3 : 2] = hash; return x; };
    clWorld({ ibRows: [row(22, '2026-08-10'), row(22, '2026-08-12')], obRows: [row(12, '2026-08-10'), row(12, '2026-08-12')], dataThrough: '2026-08-12' });
    res = lookup('2026-08-01', '2026-08-31');
    assert.deepEqual([res.meta.fallbackSource, res.meta.recordsMissing], ['sheet', ['2026-08-11']]);
  } finally { dash.ctx.clImportedWorkdays_ = realDays; }

  const note = clientFn('clCoverageNote_');
  const base = { from: '2026-12-01', recordsThrough: { inbound: '2026-12-28', outbound: '2026-12-28' }, recordsBehind: null };
  let n = note(Object.assign({}, base, { recordsMissing: ['2026-12-17', '2026-12-18'], raw: { available: true, dates: ['2026-12-18'], unreached: [] } }), 0);
  assert.equal(n.warn, true);
  assert.match(n.lines[1], /^2 workdays in this range have no call records or only part of them \(2026-12-17, 2026-12-18\), so a call on those days can be missing from them\. 1 of them could not be checked in the raw call data either\. To restore them, run CDR Tools → Make a date whole/);
  n = note(Object.assign({}, base, { recordsMissing: ['2026-12-17'], raw: { available: false, dates: [], unreached: [], reason: 'not-configured' } }), 0);
  assert.match(n.lines[2], /no CDR_IMPORT_SS_ID property/, 'and why the raw data did not help');
  n = note(Object.assign({}, base, { recordsMissing: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], raw: { available: true, dates: [], unreached: [] } }), 0);
  assert.match(n.lines[1], /1, 2, 3, 4, 5, 6, 7, 8, and 2 more\)/);
  n = note(Object.assign({}, base, { from: '2026-01-01', recordsFrom: { inbound: '2026-03-18', outbound: '2026-04-01' }, recordsMissing: [] }), 0);
  assert.deepEqual([n.warn, n.lines[1]], [false, 'Call records begin 2026-03-18 (inbound) and 2026-04-01 (outbound); earlier calls are not listed one by one.']);
});

test('CLR-2: only a date with NO per-call row is searched, and a tab that does not name the number is read three columns wide', function () {
  const P = '+1' + NUM;
  const tabs = {
    '2026-08-20': [rawLeg({ id: 'X', start: '08/20/2026 7:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' })],
    '2026-08-21': [rawLeg({ id: 'Y', start: '08/21/2026 7:00:00', dir: 'Incoming', caller: '+19995550000', callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' })],
    '2026-08-22': [rawLeg({ id: 'Z', start: '08/22/2026 8:00:00', dir: 'Outgoing', caller: '202', callerName: 'Bob Agent', callee: P, answered: true, talk: '0:00:30' }),
                   rawLeg({ id: 'Z9', start: '08/22/2026 9:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:02:00' })],
    '2026-08-23': [],
    '2026-07-01': [rawLeg({ id: 'OLD', start: '07/01/2026 7:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' })],
  };
  // Neon holds 08-20 in both tables, 08-22 inbound only, nothing for 08-21 / 08-23.
  const conn = covConn({ inThrough: '2026-08-22', outThrough: '2026-08-20',
    inDates: ['2026-08-20', '2026-08-22'], outDates: ['2026-08-20'] });
  const w = clWorld({ conn: conn, dataThrough: '2026-08-23', tabs: tabs });
  const res = lookup('2026-08-15', '2026-08-31');
  assert.deepEqual(conn.log, ['coverage inbound_calls 2026-08-15..2026-08-31', 'coverage outbound_calls 2026-08-15..2026-08-31'],
    'one read per table, over the range asked for (CLR-3)');
  assert.deepEqual(res.meta.raw, { available: true, dates: ['2026-08-21', '2026-08-22', '2026-08-23'], unreached: [], reason: '' });
  assert.deepEqual(res.rawCalls.map(function (c) { return [c.callDate, c.dir, c.people.join('+')]; }), [['2026-08-22', 'out', 'Bob Agent']],
    '08-22 has inbound records, so only its OUTBOUND call is read from the tab -- the 9:00 inbound call is already a record');
  assert.equal(w.reads.filter(function (r) { return r.indexOf('Call_Legs_2026-08-20') === 0; }).length, 0, 'a covered date is not opened');
  assert.equal(w.reads.filter(function (r) { return r.indexOf('Call_Legs_2026-07-01') === 0; }).length, 0, 'nor one outside the range');
  assert.deepEqual(w.reads.filter(function (r) { return r.indexOf('Call_Legs_2026-08-21') === 0; }), ['Call_Legs_2026-08-21:9+3'],
    'a tab with no leg naming the number costs three columns, not the grid');
  assert.deepEqual(w.reads.filter(function (r) { return r.indexOf('Call_Legs_2026-08-22') === 0; }), ['Call_Legs_2026-08-22:9+3', 'Call_Legs_2026-08-22:1+26']);
  assert.doesNotMatch(JSON.stringify(res), new RegExp(NUM), 'the number is never in the reply');
  assert.deepEqual(res.meta.recordsBehind, { from: '2026-08-21', to: '2026-08-23' });

  // A call whose own day is outside the span the coverage answers for is not
  // listed: whether a record of it exists is not known.
  const out = { meta: {} };
  const ss = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-08-21': [RAW_HDR,
    rawLeg({ id: 'E1', start: '08/19/2026 15:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' }),
    rawLeg({ id: 'E2', start: '08/21/2026 7:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' })] } });
  dash.call('callerLookupRawSection_', out, NUM, { ss: ss, held: ['2026-08-21'] },
    { inboundDates: {}, outboundDates: {}, knownFrom: '2026-08-21', knownTo: '2026-08-21' });
  assert.deepEqual(plainCl(out.rawCalls).map(function (c) { return c.callDate; }), ['2026-08-21']);
});

test('CLR-2: with no Neon and no tab copy the raw tabs still answer; out of time, the days not reached are named', function () {
  const P = '+1' + NUM;
  const tabs = {
    '2026-08-20': [rawLeg({ id: 'X', start: '08/20/2026 7:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' })],
    '2026-08-21': [rawLeg({ id: 'Y', start: '08/21/2026 7:00:00', dir: 'Outgoing', caller: '202', callerName: 'Bob Agent', callee: P })],
  };
  clWorld({ noIb: true, noOb: true, dataThrough: '2026-08-21', tabs: tabs });
  let res = lookup('2026-08-15', '2026-08-31');
  assert.equal(res.meta.available, true, 'not "unavailable": the raw data answered');
  assert.equal(res.meta.recordsUnavailable, true);
  assert.deepEqual([res.meta.inboundAvailable, res.meta.outboundAvailable], [false, false]);
  assert.deepEqual(res.rawCalls.map(function (c) { return [c.callDate, c.dir, c.answered]; }), [['2026-08-21', 'out', false], ['2026-08-20', 'in', true]], 'newest first');
  assert.deepEqual(res.meta.recordsThrough, { inbound: null, outbound: null });

  // Out of time: nothing is guessed about a day that was not read.
  clWorld({ noIb: true, noOb: true, dataThrough: '2026-08-21', tabs: tabs });
  const budget = dash.ctx.CL_RAW_BUDGET_MS_;
  dash.ctx.CL_RAW_BUDGET_MS_ = -1;
  try { res = lookup('2026-08-15', '2026-08-31'); } finally { dash.ctx.CL_RAW_BUDGET_MS_ = budget; }
  assert.deepEqual([res.meta.raw.dates, res.meta.raw.unreached], [[], ['2026-08-20', '2026-08-21']]);
  assert.deepEqual(res.rawCalls, []);

  // A raw tab that throws does not take the lookup down with it.
  const hash = dash.call('callerLookupHashPhone_', P, 'test-secret');
  const ib = new Array(22).fill(''); ib[0] = '2026-08-05'; ib[1] = 'i1'; ib[3] = hash; ib[5] = 'answered';
  clWorld({ ibRows: [ib], noOb: true, dataThrough: '2026-08-21', tabs: tabs });
  const ss = dash.ctx.cbwOpenImport_();
  ss.getSheetByName = function () { throw new Error('Service Spreadsheets timed out'); };
  res = lookup('2026-08-01', '2026-08-31');
  assert.equal(res.calls.length, 1, 'the records found are still returned');
  assert.deepEqual([res.meta.raw.available, res.meta.raw.reason], [false, 'failed']);
});

test('CLR-1: the screen\'s coverage note -- silent only when the records are current', function () {
  const note = clientFn('clCoverageNote_');
  const through = { inbound: '2026-08-28', outbound: '2026-08-28' };
  let n = note({ recordsThrough: through, recordsBehind: null, raw: { available: true, dates: [], unreached: [] } }, 0);
  assert.deepEqual([n.warn, n.lines], [false, ['Call records on file through 2026-08-28.']]);

  // The owner's case: Neon unreachable, tab copies frozen weeks back, no raw access.
  n = note({ fallbackSource: 'sheet', fallbackThrough: '2026-08-05', recordsThrough: { inbound: '2026-08-05', outbound: '2026-08-07' },
    recordsBehind: { from: '2026-08-06', to: '2026-08-28' }, raw: { available: false, dates: [], unreached: [], reason: 'not-configured' } }, 0);
  assert.equal(n.warn, true);
  assert.match(n.lines[0], /^Neon is unreachable, so this list comes from the Inbound Calls \/ Outbound Calls tab copies, which run through 2026-08-05\. The copies are made from Neon/);
  assert.equal(n.lines[1], 'Call records on file: inbound through 2026-08-05, outbound through 2026-08-07.');
  assert.match(note({ fallbackSource: 'sheet', fallbackReason: 'timeout' }, 0).lines[0], /^Neon is taking too long to answer, so this list comes from/, 'SIG-8');
  assert.equal(n.lines[2], '2026-08-06 to 2026-08-28 are not in the call records yet, so a call on those days is missing from them.');
  assert.match(n.lines[3], /^The raw call data could not be searched: the dashboard has no CDR_IMPORT_SS_ID property/);

  // Behind, and the raw data covered part of the gap.
  n = note({ recordsThrough: { inbound: '2026-08-20', outbound: '2026-08-20' }, recordsBehind: { from: '2026-08-21', to: '2026-08-27' },
    raw: { available: true, dates: ['2026-08-24', '2026-08-25', '2026-08-26'], unreached: ['2026-08-27'] } }, 2);
  assert.equal(n.warn, true);
  assert.ok(n.lines.indexOf('The raw call data was searched for the 3 days the records lack (2026-08-24 to 2026-08-26): 2 calls found, listed first.') !== -1);
  assert.ok(n.lines.indexOf('1 more day was not reached in time — look up a shorter range to cover it.') !== -1);
  assert.ok(n.lines.indexOf('3 days in that span have no raw data held and cannot be checked here.') !== -1, '08-21, -22, -23: no tab');

  n = note({ recordsThrough: { inbound: '2026-08-20', outbound: '2026-08-20' }, recordsBehind: { from: '2026-08-21', to: '2026-08-21' },
    raw: { available: true, dates: ['2026-08-21'], unreached: [] } }, 0);
  assert.deepEqual(n.lines.slice(1), ['2026-08-21 is not in the call records yet, so a call on that day is missing from them.',
    'The raw call data was searched for the 1 day the records lack (2026-08-21): no call to or from this number on it.']);

  n = note({ recordsThrough: { inbound: '2026-08-20', outbound: '2026-08-20' }, recordsBehind: { from: '2026-08-21', to: '2026-08-22' },
    raw: { available: true, dates: [], unreached: [] } }, 0);
  assert.equal(n.lines[2], 'No raw call data is held for those days, so they cannot be checked here.');

  n = note({ recordsUnavailable: true, inboundAvailable: false, outboundAvailable: false, recordsThrough: { inbound: null, outbound: null },
    recordsBehind: { from: null, to: '2026-08-28' }, raw: { available: true, dates: ['2026-08-27'], unreached: [] } }, 1);
  assert.equal(n.lines[0], 'The call records could not be read at all: Neon is unreachable and there is no tab copy.');
  assert.match(n.lines[1], /^Days up to 2026-08-28 are not in the call records yet/);

  // One table unavailable: the other's reach is still stated.
  n = note({ outboundAvailable: false, recordsThrough: { inbound: '2026-08-28', outbound: null }, recordsBehind: null }, 0);
  assert.deepEqual(n.lines, ['Call records on file: inbound through 2026-08-28.']);
  assert.deepEqual(note({}, 0), { warn: false, lines: [] }, 'an older server reply breaks nothing');
  // Days not reached in time are a warning by themselves.
  n = note({ recordsThrough: through, recordsBehind: null, raw: { available: true, dates: ['2026-08-27'], unreached: ['2026-08-26'] } }, 0);
  assert.equal(n.warn, true);
});

test('CLR-1: "last contact on record" is the newest entry across the records, the raw data and the day summaries', function () {
  const last = clientFn('clLastContact_');
  assert.equal(last([], [], [], []), null);
  assert.deepEqual(last([{ callDate: '2026-08-05', callStart: '07:00:00' }], [{ callDate: '2026-08-07', callStart: '09:00:00' }], [], []),
    { date: '2026-08-07', dir: 'out' });
  assert.deepEqual(last([{ callDate: '2026-08-07', callStart: '10:00:00' }], [{ callDate: '2026-08-07', callStart: '09:00:00' }], [], []),
    { date: '2026-08-07', dir: 'in' }, 'same day: the later call');
  assert.deepEqual(last([{ callDate: '2026-08-05' }], [], [{ callDate: '2026-08-26', callStart: '08:00:00', dir: 'out' }], [{ callDate: '2026-08-01' }]),
    { date: '2026-08-26', dir: 'out' }, 'a call found only in the raw data IS the last contact');

  // The renderer uses both, above the list, and an empty result says what was searched.
  const cl = fs2.readFileSync(path2.join(DASH_DIR, 'script-10-escalations.html'), 'utf8');
  const render = cl.slice(cl.indexOf('function clRenderResults_('), cl.indexOf('function clHistoryHtml_('));
  assert.match(render, /const cover = clCoverageNote_\(meta, rawCalls\.length\);/);
  assert.match(render, /<strong>Last contact on record:<\/strong>/);
  assert.match(render, /cover\.warn \? 'ds-note is-warn' : 'is-quiet'/);
  assert.ok(render.indexOf('if (rawCalls.length) html += clRawHtml_(rawCalls);') < render.indexOf('if (merged.length) html += clGroupByDayHtml_(merged);'),
    'the raw-data calls are the newest days: listed first');
  assert.match(render, /\+ \(cover\.lines\.length \? ' ' \+ cover\.lines\.join\(' '\) : ''\);/, 'the empty state carries the note too');
  assert.match(render, /cover\.warn \? 'No calls found in what could be searched' : 'No calls found'/);
  // The raw section never prints a field a raw call does not carry.
  const raw = cl.slice(cl.indexOf('function clRawHtml_('), cl.indexOf('function clRenderResults_('));
  assert.doesNotMatch(raw, /callId|caller|dialIn|journey/);
  assert.match(raw, /not yet in the call records/);
});

test('CLR-2: a missing tab copy lists no record of that direction, so the raw tabs are searched for it on every held day', function () {
  const P = '+1' + NUM;
  const hash = dash.call('callerLookupHashPhone_', P, 'test-secret');
  const ob = new Array(12).fill(''); ob[0] = '2026-08-20'; ob[1] = 'o1'; ob[2] = hash; ob[3] = 'Bob Agent'; ob[6] = 'TRUE'; ob[10] = '10:00:00';
  const tabs = { '2026-08-20': [
    rawLeg({ id: 'I', start: '08/20/2026 7:00:00', dir: 'Incoming', caller: P, callee: '201', calleeName: 'Anna Agent', answered: true, talk: '0:01:00' }),
    rawLeg({ id: 'O', start: '08/20/2026 10:00:00', dir: 'Outgoing', caller: '202', callerName: 'Bob Agent', callee: P, answered: true, talk: '0:00:30' })] };
  clWorld({ noIb: true, obRows: [ob], dataThrough: '2026-08-20', tabs: tabs });
  const res = lookup('2026-08-15', '2026-08-20');
  assert.equal(res.meta.inboundAvailable, false);
  assert.equal(res.outboundCalls.length, 1, 'the outbound call is a record');
  assert.deepEqual(res.rawCalls.map(function (c) { return c.dir; }), ['in'], 'only the inbound call comes from the raw tab -- the outbound one is not listed twice');
});

