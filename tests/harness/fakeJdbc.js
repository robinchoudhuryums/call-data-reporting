'use strict';

// STH-2 (broad-scan 262, F30): the one setQueryTimeout double. Apps Script's
// JDBC refuses a value over 30 s with "Invalid argument" (NTQ-1, measured live).
// Most callers wrap the call in try/catch, so a refusal there does not throw:
// it leaves the statement UNBOUNDED. A no-op double therefore let any computed
// value through, and only a regex over the source looked at the literal ones.
//
// So this double does two things: it THROWS like the platform, and it RECORDS
// the refusal. A test file that ends with an unclaimed refusal exits non-zero,
// even when production code swallowed the throw.

const MAX_QUERY_TIMEOUT_S = 30;
let refused = [];

/**
 * A `setQueryTimeout` method for a statement double. `onAccept(seconds)` is
 * called for an accepted value (a suite that records the timeouts passes it).
 */
function queryTimeout(onAccept) {
  return function (seconds) {
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds > MAX_QUERY_TIMEOUT_S) {
      const err = new Error('Invalid argument: ' + seconds);
      refused.push({ seconds: seconds, at: String(err.stack || '').split('\n').slice(2, 4).join(' | ') });
      throw err;
    }
    if (onAccept) onAccept(seconds);
  };
}

/** Returns and clears the recorded refusals -- for a test that provokes one on purpose. */
function takeRefusedTimeouts() {
  const out = refused;
  refused = [];
  return out;
}

process.on('exit', function () {
  if (!refused.length) return;
  console.error('STH-2: ' + refused.length + ' setQueryTimeout call(s) the platform would refuse (over '
    + MAX_QUERY_TIMEOUT_S + ' s, or not a whole number); inside a try/catch the statement runs unbounded:');
  refused.forEach(function (r) { console.error('  ' + r.seconds + r.at); });
  process.exitCode = 1;
});

module.exports = { queryTimeout, takeRefusedTimeouts, MAX_QUERY_TIMEOUT_S };
