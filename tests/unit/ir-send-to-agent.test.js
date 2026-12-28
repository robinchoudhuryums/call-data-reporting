'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// "Email this Individual Report to the agent" (owner ruling 2026-09).
//
// Managers were mailing an agent's report to THEMSELVES and forwarding it.
// This sends it directly -- and the whole risk of that convenience is
// MIS-DELIVERY, so the recipient is resolved and authorized entirely
// SERVER-side. The client supplies an agent NAME (and optionally a typed
// address); it can never name a destination we trust. Three gates, each
// pinned below:
//   1. DEPT   -- caller entitled to the agent's dept AND the agent is on
//                that dept's roster (exact INV-04 match);
//   2. ADDRESS-- the registered Access Control address wins whenever one
//                exists; a typed address is consulted only without one;
//   3. DOMAIN -- a typed address must be on the sender's own domain (or one
//                listed in AGENT_EMAIL_DOMAINS).
// Plus: the send-to-self path is UNCHANGED when sendToAgent is absent.

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'EmailKit.gs', 'IndividualReport.gs'],   // Data.gs: isIsoDate_ (AC-2)
});

// A-5: the payload must now BE a PNG (magic bytes), not merely a data URL.
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);
const PNG = 'data:image/png;base64,' + PNG_BYTES.toString('base64');

// Access Control rows: [email, dept, notes, role, agentName]
const AC_ROWS = [
  ['mgr@co.com', 'CSR', '', 'manager', ''],
  ['anna@co.com', 'CSR', '', 'agent', 'Anna Smith'],
];

function install(opts) {
  opts = opts || {};
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@co.com' };
  if (opts.props) Object.keys(opts.props).forEach(function (k) { h.state.props[k] = opts.props[k]; });
  h.state.userEmail = opts.email || 'mgr@co.com';
  h.state.sentEmails = [];
  h.ctx.resolveUser_ = function () {
    return opts.user || { role: 'manager', email: 'mgr@co.com',
                          department: 'CSR', departments: ['CSR'] };
  };
  h.ctx.getAllDepartments_ = function () { return ['CSR', 'Sales']; };
  h.ctx.getRosterForDepartment_ = function (d) {
    return { names: d === 'CSR' ? ['Anna Smith', 'Bob Jones'] : ['Cara Lee'],
             byAgent: {}, allExtensions: {} };
  };
  h.ctx.logReportUsage_ = function () {};
  // AC-2: the agent's copy carries figures the SERVER computes for exactly
  // that agent + window. Stubbed here (the IR builder has its own suite);
  // `figureCalls` records what the send asked it for.
  figureCalls = [];
  h.ctx.computeIndividualReport_ = function (dept, from, to, agents) {
    figureCalls.push({ dept: dept, from: from, to: to, agents: Array.from(agents) });
    return { dateLabel: 'Sep 1, 2026 - Sep 7, 2026',
             summaryData: [{ name: agents[0], stats: { rung: 44, missed: 3, answered: 41, pct: '93.2%',
                                                      ttt: '2:10:00', att: '0:03:10' } }] };
  };
  h.ctx.openSpreadsheet_ = function () {
    return {
      getSheetByName: function (n) {
        if (n !== 'Access Control') return null;
        const rows = opts.acRows === undefined ? AC_ROWS : opts.acRows;
        return {
          getLastRow: function () { return rows.length + 1; },
          getLastColumn: function () { return opts.acWidth || 5; },
          getRange: function (row, col, numRows, numCols) {
            return { getValues: function () {
              return rows.slice(row - 2, row - 2 + numRows)
                         .map(function (r) { return r.slice(col - 1, col - 1 + numCols); });
            } };
          },
        };
      },
    };
  };
}

let figureCalls = [];

// The client's request shape since AC-2: an agent send also carries the
// report's agent list and window (script-6-ir.html::irEmailToAgent_).
function send(req) {
  const base = { imageBase64: PNG, dateLabel: 'Aug 2026' };
  if (req && req.sendToAgent && req.agentName && !('agents' in req)) {
    base.agents = [req.agentName]; base.from = '2026-09-01'; base.to = '2026-09-07';
  }
  return h.call('sendIndividualReportEmail', Object.assign(base, req));
}

test('send-to-self is UNCHANGED when sendToAgent is absent', function () {
  install({});
  const res = send({});
  assert.equal(res.to, 'mgr@co.com');
  assert.equal(res.sentToAgent, null);
  assert.equal(h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject || ''); }).length, 1, 'one real email (plus the EML-2 admin copy)');
  assert.equal(h.state.sentEmails[0].to, 'mgr@co.com');
  assert.match(h.state.sentEmails[0].htmlBody, /sent only to you/);
});

test('gate 2: the REGISTERED address wins, and the client cannot override it', function () {
  install({});
  const res = send({ sendToAgent: true, department: 'CSR', agentName: 'Anna Smith' });
  assert.equal(res.to, 'anna@co.com', 'resolved from Access Control, not from the client');
  assert.equal(res.sentToAgent, 'Anna Smith');
  assert.equal(h.state.sentEmails[0].to, 'anna@co.com');
  // The agent should know who sent it and where to ask questions.
  assert.match(h.state.sentEmails[0].htmlBody, /Sent to you by mgr@co\.com/);
  // A different typed address is refused outright rather than silently ignored.
  assert.throws(function () {
    send({ sendToAgent: true, department: 'CSR', agentName: 'Anna Smith',
           toEmail: 'someone.else@co.com' });
  }, /registered address on file/);
});

test('gate 3: a typed address is allowed only on an allowed domain', function () {
  // Bob has no Access Control row -> a typed address is consulted.
  install({});
  const ok = send({ sendToAgent: true, department: 'CSR', agentName: 'Bob Jones',
                    toEmail: 'bob@co.com' });
  assert.equal(ok.to, 'bob@co.com');

  install({});
  assert.throws(function () {
    send({ sendToAgent: true, department: 'CSR', agentName: 'Bob Jones',
           toEmail: 'bob@gmail.com' });
  }, /company address/, 'an off-domain address must never receive performance data');

  install({});
  assert.throws(function () {
    send({ sendToAgent: true, department: 'CSR', agentName: 'Bob Jones', toEmail: 'not-an-email' });
  }, /email address/);

  install({});
  assert.throws(function () {
    send({ sendToAgent: true, department: 'CSR', agentName: 'Bob Jones' });
  }, /No address is on file/);
});

test('gate 3: AGENT_EMAIL_DOMAINS widens the allowlist (a second company domain)', function () {
  install({ props: { AGENT_EMAIL_DOMAINS: '@other.com, third.com' } });
  assert.equal(send({ sendToAgent: true, department: 'CSR', agentName: 'Bob Jones',
                      toEmail: 'bob@other.com' }).to, 'bob@other.com');
  install({ props: { AGENT_EMAIL_DOMAINS: '@other.com' } });
  assert.throws(function () {
    send({ sendToAgent: true, department: 'CSR', agentName: 'Bob Jones', toEmail: 'b@elsewhere.com' });
  }, /company address/);
});

test('gate 1: a crafted agent name or another dept reaches nobody', function () {
  install({});
  assert.throws(function () {
    send({ sendToAgent: true, department: 'CSR', agentName: 'Not A Real Agent',
           toEmail: 'x@co.com' });
  }, /not on the CSR roster/, 'an off-roster name must not be mailable');

  // A CSR manager may not send for a Sales agent (assertDeptAccess_ pins them).
  install({});
  assert.throws(function () {
    send({ sendToAgent: true, department: 'Sales', agentName: 'Cara Lee', toEmail: 'c@co.com' });
  }, /authorized/i);

  install({});
  assert.throws(function () {
    send({ sendToAgent: true, agentName: 'Anna Smith' });
  }, /department is required/);
});

test('an ADMIN may send for any dept; the agent gate still applies', function () {
  const admin = { role: 'admin', email: 'admin@co.com', department: null, departments: [] };
  install({ email: 'admin@co.com', user: admin });
  assert.equal(send({ sendToAgent: true, department: 'Sales', agentName: 'Cara Lee',
                      toEmail: 'cara@co.com' }).to, 'cara@co.com');
  install({ email: 'admin@co.com', user: admin });
  assert.throws(function () {
    send({ sendToAgent: true, department: 'Sales', agentName: 'Anna Smith', toEmail: 'a@co.com' });
  }, /not on the Sales roster/, 'right dept, wrong roster: still refused');
});

test('a pre-migration Access Control sheet (no Agent Name column) falls back to typed', function () {
  install({ acWidth: 3, acRows: [['mgr@co.com', 'CSR', '']] });
  assert.equal(send({ sendToAgent: true, department: 'CSR', agentName: 'Anna Smith',
                      toEmail: 'anna@co.com' }).to, 'anna@co.com');
});


// ---- A-5 (broad-scan 2026-09-17): the image and the subject are client-supplied ----

test('A-5: a non-PNG payload is refused even when it is a well-formed data URL', function () {
  install();
  assert.throws(function () {
    h.call('sendIndividualReportEmail', { imageBase64: 'data:image/png;base64,' + Buffer.from('not a png').toString('base64'), dateLabel: 'x' });
  }, /not a PNG/);
  assert.throws(function () {
    h.call('sendIndividualReportEmail', { imageBase64: 'data:text/html;base64,' + Buffer.from('<b>').toString('base64'), dateLabel: 'x' });
  }, /Malformed image payload/);
  assert.equal(h.state.sentEmails.length, 0);
});

test('A-5: an oversize payload is refused before decoding', function () {
  install();
  const big = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((8 * 1024 * 1024 + 4096) / 0.75));
  assert.throws(function () {
    h.call('sendIndividualReportEmail', { imageBase64: big, dateLabel: 'x' });
  }, /too large/);
  assert.equal(h.state.sentEmails.length, 0);
});

test('A-5: the subject is one printable line, capped -- a header-injection label cannot reach the mail', function () {
  install();
  h.call('sendIndividualReportEmail', { imageBase64: PNG, dateLabel: 'Aug 2026\r\nBcc: evil@x.com\n' + 'z'.repeat(300) });
  assert.equal(h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject || ''); }).length, 1);
  const subj = h.state.sentEmails[0].subject;
  // The CR/LF that would have started a new header is flattened to a space:
  // "Bcc: evil@x.com" survives only as inert subject TEXT.
  assert.doesNotMatch(subj, /[\r\n]/);
  assert.ok(subj.length <= 'Individual Report: '.length + 120, 'capped: ' + subj.length);
  assert.match(subj, /^Individual Report: Aug 2026 Bcc: evil@x\.com z/);
});

test('A-5: an Access Control read failure SURFACES instead of reading as "no address on file"', function () {
  install();
  const realOpen = h.ctx.openSpreadsheet_;
  h.ctx.openSpreadsheet_ = function () {
    const ss = realOpen();
    const sheet = ss.getSheetByName('Access Control');
    sheet.getRange = function () { throw new Error('Service Spreadsheets timed out'); };
    return { getSheetByName: function (n) { return n === 'Access Control' ? sheet : null; } };
  };
  // Anna HAS a registered address; with the read swallowed, a typed address
  // would have been accepted for her. It must refuse instead.
  assert.throws(function () {
    h.call('sendIndividualReportEmail', { imageBase64: PNG, dateLabel: 'x', sendToAgent: true,
      department: 'CSR', agentName: 'Anna Smith', toEmail: 'anna.other@co.com' });
  }, /Could not read Access Control/);
  assert.equal(h.state.sentEmails.length, 0);
});

// SEC-3 (broad-scan 2026-09-23): the gate was a bare `role === 'none'` check,
// so the AGENT role (and any future role) reached the send-to-self path.
test('SEC-3: an agent (or any non-manager role) cannot send an IR email', function () {
  install({ user: { role: 'agent', email: 'anna@co.com', department: null, departments: [],
                    agentDept: 'CSR', agentName: 'Anna Smith' } });
  assert.throws(function () { send({}); }, /Not authorized/);
  install({ user: { role: 'supervisor', email: 'x@co.com', department: 'CSR', departments: ['CSR'] } });
  assert.throws(function () { send({}); }, /Not authorized/);
  assert.equal(h.state.sentEmails.length, 0);
  install({ email: 'admin@co.com', user: { role: 'admin', email: 'admin@co.com', department: null, departments: ['CSR', 'Sales'] } });
  assert.equal(send({}).to, 'admin@co.com', 'admins still send to themselves');
});


// ---- AC-2 (owner ruling 2026-10-02, option B) --------------------------------
test('AC-2: the server refuses an agent send whose report is not exactly that one agent', function () {
  install({});
  [{ agents: ['Anna Smith', 'Bob Jones'] }, { agents: ['Bob Jones'] }, { agents: [] }, { agents: null }]
    .forEach(function (extra) {
      assert.throws(function () {
        send(Object.assign({ sendToAgent: true, department: 'CSR', agentName: 'Anna Smith',
                             from: '2026-09-01', to: '2026-09-07' }, extra));
      }, /ONE agent/, JSON.stringify(extra));
    });
  assert.equal(h.state.sentEmails.length, 0, 'nothing was sent');
});

test('AC-2: a missing, inverted or over-cap window is refused', function () {
  install({});
  [{ from: '', to: '2026-09-07' }, { from: '2026-09-08', to: '2026-09-07' }, { from: 'Sept', to: '2026-09-07' }]
    .forEach(function (w) {
      assert.throws(function () {
        send(Object.assign({ sendToAgent: true, department: 'CSR', agentName: 'Anna Smith', agents: ['Anna Smith'] }, w));
      }, /window is missing or invalid/, JSON.stringify(w));
    });
  assert.throws(function () {
    send({ sendToAgent: true, department: 'CSR', agentName: 'Anna Smith', agents: ['Anna Smith'],
           from: '2020-01-01', to: '2026-09-07' });
  }, /capped/);
});

test('AC-2: the agent copy carries SERVER-computed figures for exactly that agent and window, and a server label', function () {
  install({});
  send({ sendToAgent: true, department: 'CSR', agentName: 'Anna Smith', dateLabel: 'CLIENT LABEL' });
  assert.deepEqual(figureCalls, [{ dept: 'CSR', from: '2026-09-01', to: '2026-09-07', agents: ['Anna Smith'] }]);
  const mail = h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject || ''); })[0];
  assert.equal(mail.subject, 'Individual Report: Sep 1, 2026 - Sep 7, 2026', 'subject from the server window, not the client');
  assert.match(mail.htmlBody, />41</, 'answered');
  assert.match(mail.htmlBody, />93\.2%</, 'answer rate');
  assert.match(mail.htmlBody, />0:03:10</, 'ATT');
  assert.match(mail.htmlBody, /cid:reportImg/, 'the image still rides along as a supplement');
  assert.doesNotMatch(mail.htmlBody, /CLIENT LABEL/);
});

test('AC-2: send-to-self takes none of this (no figures, the client label as before)', function () {
  install({});
  send({ dateLabel: 'My label' });
  assert.equal(figureCalls.length, 0);
  assert.equal(h.state.sentEmails[0].subject, 'Individual Report: My label');
});

test('AC-2: the client sends the report\'s agent list and window with every agent send (source pin)', function () {
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'script-6-ir.html'), 'utf8');
  const start = src.indexOf('function irEmailToAgent_(');
  const body = src.slice(start, src.indexOf('\n  }\n', start));
  assert.match(body, /agents: agents\.slice\(\), from: meta\.from \|\| '', to: meta\.to \|\| ''/);
});

// ── EGC-4 (cycle 262, scan F12): registered under ANOTHER department's row ───
test('EGC-4: an agent on two rosters is reached at the address registered under the other one', function () {
  const cara = ['cara@co.com', 'Sales', '', 'agent', 'Cara Lee'];
  const roster = function (names) { h.ctx.getRosterForDepartment_ = function () { return { names: names, byAgent: {}, allExtensions: {} }; }; };
  install({ acRows: AC_ROWS.concat([cara]) });
  roster(['Anna Smith', 'Cara Lee']);                 // Cara is on CSR's roster too
  const res = send({ sendToAgent: true, department: 'CSR', agentName: 'Cara Lee' });
  assert.equal(res.to, 'cara@co.com', 'was: "No address is on file for Cara Lee. Enter their work email"');
  assert.throws(function () { send({ sendToAgent: true, department: 'CSR', agentName: 'Cara Lee', toEmail: 'c.lee@co.com' }); },
    /registered address on file/, 'and a typed one is no longer accepted in its place');
  const addr = function (dept, name) { return h.call('irRegisteredAgentEmail_', dept, name); };
  // This department's own row wins, wherever it stands in the sheet.
  install({ acRows: [cara, ['cara.csr@co.com', 'CSR', '', 'agent', 'Cara Lee']] });
  roster(['Cara Lee']);
  assert.equal(addr('CSR', 'Cara Lee'), 'cara.csr@co.com');
  // Two different addresses elsewhere: not guessed between.
  install({ acRows: [cara, ['cara2@co.com', 'PAP', '', 'agent', 'Cara Lee']] });
  roster(['Cara Lee']);
  assert.equal(addr('CSR', 'Cara Lee'), '');
  // Not on this roster (a floater on screen): their address is not handed over.
  install({ acRows: [cara] });
  roster(['Anna Smith']);
  assert.equal(addr('CSR', 'Cara Lee'), '');
  // A manager's row that happens to carry the name is not an agent's address.
  install({ acRows: [['boss@co.com', 'Sales', '', 'manager', 'Cara Lee']] });
  roster(['Cara Lee']);
  assert.equal(addr('CSR', 'Cara Lee'), '');
});
