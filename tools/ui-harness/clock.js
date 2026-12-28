'use strict';
/**
 * STH-7: the harness's calendar day is PINNED, so the gate gives the same
 * answer whatever day it runs. On the real clock it went red on 1 January:
 * the year-to-date window shrank to a day or two, so the checks on month bars,
 * the year calendar and the "since capture" caption had nothing to look at.
 *
 * Requiring this file moves Node's Date to HARNESS_TODAY; the generators and
 * builders require it BEFORE loadGas (which hands the host Date to the server
 * code). The builders put clockScript() first in each page's <head>, so the
 * client reads the same day. Only the DAY is pinned: the time of day is the
 * real one and keeps running, so ages and timers behave normally.
 *
 * UI_HARNESS_TODAY=YYYY-MM-DD runs the whole gate as another day. Rebuild the
 * sites after changing it (ci.mjs always does).
 */
const HARNESS_TODAY = process.env.UI_HARNESS_TODAY || '2026-10-21';
const DAY = HARNESS_TODAY.match(/^(\d{4})-(\d{2})-(\d{2})$/);
if (!DAY) throw new Error('UI_HARNESS_TODAY must be YYYY-MM-DD, got: ' + HARNESS_TODAY);

// Runs in Node AND, through its source text, in the page: no outer references.
// Running it twice is harmless: the second offset is measured from the pinned day, so 0.
function installClock(y, m, d) {
  const Real = Date;
  const n = new Real();
  const off = new Real(y, m - 1, d).getTime() - new Real(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const now = function () { return Real.now() + off; };
  globalThis.Date = new Proxy(Real, {
    construct: function (T, args, NT) { return Reflect.construct(T, args.length ? args : [now()], NT); },
    apply: function () { return new Real(now()).toString(); },
    get: function (T, k) { return k === 'now' ? now : T[k]; },
  });
}
const ARGS = [Number(DAY[1]), Number(DAY[2]), Number(DAY[3])];
installClock.apply(null, ARGS);

/** The same clock as a script tag, for the top of a built page's <head>. */
function clockScript() {
  return '<script>(' + installClock.toString() + ')(' + ARGS.join(', ') + ');</script>';
}
/** `html` with the clock first in its <head>; throws when there is no <head>. */
function withClock(html) {
  if (html.indexOf('<head>') === -1) throw new Error('clock.js: the page has no <head> to put the clock in');
  return html.replace('<head>', function () { return '<head>\n' + clockScript(); });
}

module.exports = { HARNESS_TODAY: HARNESS_TODAY, withClock: withClock };
