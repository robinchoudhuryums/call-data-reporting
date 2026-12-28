'use strict';

// STH-3 (broad-scan 262, F63): what ci.mjs counts as a passing driver.
//
// A driver used to pass on its exit code alone, so a block behind an `if` that
// stopped being true, or an early return, removed checks and stayed green. Each
// STAGES entry now declares the fewest checks its driver may run, and the run
// must SAY how many it ran: the driver's own last "N/M ... checks passed" line.
// Exit 0 with no such line means the driver never reached its end.

const COUNT_RE = /(\d+)\/(\d+)[^\n]*\bchecks passed/g;

/** { ok, checks, why } -- `why` is '' when ok. */
function judgeDriver(code, out, floor) {
  const all = [...String(out || '').matchAll(COUNT_RE)];
  const last = all.length ? all[all.length - 1] : null;
  const checks = last ? Number(last[2]) : null;
  if (code !== 0) return { ok: false, checks: checks, why: 'exit ' + code };
  if (!last) return { ok: false, checks: null, why: 'exit 0 but no "N/M checks passed" line: it never reached its report' };
  if (Number(last[1]) !== checks) return { ok: false, checks: checks, why: 'exit 0 but only ' + last[1] + ' of ' + checks + ' checks passed' };
  if (!(Number(floor) > 0)) return { ok: false, checks: checks, why: 'no minimum check count in ci.mjs STAGES (it ran ' + checks + ')' };
  if (checks < floor) {
    return { ok: false, checks: checks, why: 'ran ' + checks + ' checks, below its minimum of ' + floor
      + ': some were skipped. If they were removed on purpose, lower the minimum in ci.mjs in the same commit' };
  }
  return { ok: true, checks: checks, why: '' };
}

module.exports = { judgeDriver };
