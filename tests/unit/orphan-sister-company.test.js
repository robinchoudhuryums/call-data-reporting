'use strict';

// OF-1 (owner 2026-12-11): the Outlier Fix list leaves off a sister company's
// staff. Universal Dialysis's agents are rung through its queue (ext 782,
// UDC_A_Q_Main), so they reach DQE Historical Data, but they are on no roster
// and never will be -- they buried the real outliers. The rule: a name is left
// off only when EVERY queue extension its rows carry is a sister-company one
// (ORPHAN_SISTER_QUEUE_EXTS_). Anyone also seen on one of our queues stays.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid, dqeRow, dqeSheet } = require('../harness/fixtures');

const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'OrphanFix.gs', 'Alerts.gs', 'DeptConfig.gs'],
  capture: ['ORPHAN_SISTER_QUEUE_EXTS_', 'ORPHAN_FIX_INIT_CACHE_KEY'] });
const J = function (x) { return JSON.parse(JSON.stringify(x)); };

const PH_HEADER = ['Timestamp', 'Step', 'Status', 'Rows', 'Duration (ms)', 'Notes'];
function isoDaysAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
const d2 = isoDaysAgo(2), d3 = isoDaysAgo(3);
function at(iso) { return new Date(iso + 'T12:00:00'); }

function install(dqe, health) {
  h.state.userEmail = 'admin@x.com';
  h.state.props = { ADMIN_EMAILS: 'admin@x.com', SPREADSHEET_ID: 'fake' };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 101', 'Bob, 102'] }),
    'Pipeline Health': [PH_HEADER].concat(health || []),
    'DQE Historical Data': dqeSheet(dqe),
  } });
  h.state.cache.clear();
  ['DQE_DATE_BOUNDS_MEMO_', 'DQE_SHEET_ROWS_MEMO_', 'DQE_DATE_COL_MEMO_', 'DQE_EXT_GRID_MEMO_'].forEach(function (m) {
    if (m in h.ctx) h.ctx[m] = null;
  });
}

test('OF-1: ext 782 is the Universal Dialysis queue', function () {
  assert.deepEqual(Object.keys(h.consts.ORPHAN_SISTER_QUEUE_EXTS_), ['782']);
  assert.match(h.consts.ORPHAN_SISTER_QUEUE_EXTS_['782'], /UDC_A_Q_Main/);
});

test('OF-1: a name seen only on ext 782 is left off; real outliers and mixed names stay', function () {
  install([
    dqeRow({ date: at(d2), agent: 'Uma Dialysis', ext: '782', rung: 3, answered: 3 }),
    dqeRow({ date: at(d3), agent: 'Uma Dialysis', ext: '782', rung: 2, answered: 2 }),
    dqeRow({ date: at(d2), agent: 'Typo Bobb', ext: '103', rung: 2, answered: 2 }),
    // Also rung through one of OUR queues on one day: still listed.
    dqeRow({ date: at(d2), agent: 'Mixed Mia', ext: '782', rung: 1, answered: 1 }),
    dqeRow({ date: at(d3), agent: 'Mixed Mia', ext: '103', rung: 1, answered: 1 }),
    // Both on one row (col D can hold several): still listed.
    dqeRow({ date: at(d2), agent: 'Both Bea', ext: '782,103', rung: 1, answered: 1 }),
    // No extension at all: no sister evidence, still listed.
    dqeRow({ date: at(d2), agent: 'Blank Ben', ext: '', rung: 1, answered: 1 }),
  ]);
  const stats = {};
  const got = J(h.call('computeOrphans_', { stats: stats }));
  assert.deepEqual(got.map(function (o) { return o.name; }), ['Blank Ben', 'Both Bea', 'Mixed Mia', 'Typo Bobb']);
  assert.equal(stats.sisterHidden, 1);
  // The sample column is unchanged for a listed name.
  assert.deepEqual(got.filter(function (o) { return o.name === 'Mixed Mia'; })[0].sampleExts, ['103', '782']);
});

test('OF-1: the Overview nag (no stats object) gets the same list', function () {
  install([
    dqeRow({ date: at(d2), agent: 'Uma Dialysis', ext: '782', rung: 3, answered: 3 }),
    dqeRow({ date: at(d2), agent: 'Typo Bobb', ext: '103', rung: 2, answered: 2 }),
  ]);
  assert.deepEqual(J(h.call('computeOrphans_')).map(function (o) { return o.name; }), ['Typo Bobb']);
});

function directNote(iso, list) {
  const p = iso.split('-');
  return new Date(+p[0], +p[1] - 1, +p[2], 12).toDateString()
    + ' | agents=1 missedBusy=0 missedFree=0 neon=ok | unrostered=' + JSON.stringify(list);
}

test('OF-1: on an unlisted direct extension they stay off; on one OUR roster lists they are listed', function () {
  install([dqeRow({ date: at(d2), agent: 'Uma Dialysis', ext: '782', rung: 3, answered: 3 })],
    [[new Date(), 'processIntegratedHistory:Direct', 'success', 5, 100, directNote(d2, [['Uma Dialysis', '733', '', 4]])]]);
  let stats = {};
  assert.deepEqual(J(h.call('computeOrphans_', { stats: stats })), []);
  assert.equal(stats.sisterHidden, 1);

  // On Anna's extension 101: that touches our own people's direct-call credit.
  install([dqeRow({ date: at(d2), agent: 'Uma Dialysis', ext: '782', rung: 3, answered: 3 })],
    [[new Date(), 'processIntegratedHistory:Direct', 'success', 5, 100, directNote(d2, [['Uma Dialysis', '101', 'Anna', 4]])]]);
  stats = {};
  const got = J(h.call('computeOrphans_', { stats: stats }));
  assert.equal(got.length, 1);
  assert.equal(got[0].name, 'Uma Dialysis');
  assert.equal(got[0].directListedFor, 'Anna');
  assert.equal(stats.sisterHidden, 0, 'listed, so not counted as left off');
});

test('OF-1: the modal init says how many were left off and names the queue; the cache key moved', function () {
  install([
    dqeRow({ date: at(d2), agent: 'Uma Dialysis', ext: '782', rung: 3, answered: 3 }),
    dqeRow({ date: at(d2), agent: 'Ula Dialysis', ext: '782', rung: 1, answered: 1 }),
    dqeRow({ date: at(d2), agent: 'Typo Bobb', ext: '103', rung: 2, answered: 2 }),
  ]);
  const init = J(h.call('getOrphanFixInit'));
  assert.deepEqual(init.orphans.map(function (o) { return o.name; }), ['Typo Bobb']);
  assert.deepEqual(init.sisterHidden, { count: 2, queues: [{ ext: '782', label: 'UDC_A_Q_Main (Universal Dialysis)' }] });
  assert.equal(h.consts.ORPHAN_FIX_INIT_CACHE_KEY, 'orphanFix:init:v2');
});
