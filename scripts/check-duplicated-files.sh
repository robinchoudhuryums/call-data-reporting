#!/usr/bin/env bash
# INV-16 drift guard.
#
# Two Apps Script files are duplicated across the cdr-report and
# cdr-import projects and MUST stay byte-identical (Apps Script has no
# cross-project sharing). A one-sided edit silently diverges the two
# pipelines. This script diffs both pairs and exits non-zero on drift.
#
# Also guards the FUNCTION-level duplication of
# sanitizeAbandonedCellForNeon_ (cdr-report/neonbackfill.js vs
# cdr-import/NeonMirror.js) -- the same INV-16 discipline at function
# granularity (F-24; previously only kept in sync by hand).
#
# Usage:
#   bash scripts/check-duplicated-files.sh
# Wired as a non-blocking SessionStart hook in .claude/settings.json so
# drift surfaces at the start of every Claude Code session; also usable
# in CI or a pre-commit hook.
set -u

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root" || exit 0

status=0

check_pair() {
  local a="$1" b="$2"
  # F-56: a MISSING file in a pair that must exist in both projects is a
  # failure, not a skip -- an accidental delete/rename must not pass CI.
  if [ ! -f "$a" ] || [ ! -f "$b" ]; then
    echo "⚠️  INV-16 FAILURE: missing file ('$a' or '$b') — both copies must exist."
    status=1
    return
  fi
  if ! diff -q "$a" "$b" >/dev/null 2>&1; then
    echo "⚠️  INV-16 DRIFT: '$a' and '$b' differ — they must stay byte-identical."
    echo "    Reconcile both copies before editing either. Inspect with:"
    echo "      diff $a $b"
    status=1
  fi
}

# Extract one top-level function body so a function-level duplicate can be
# diffed. TST-6: tracks BRACE DEPTH instead of stopping at the first
# column-0 `}` -- a column-0 `}` inside the body (template literal, pasted
# block) used to truncate both extractions there, hiding any drift below it.
# (Brace counting is naive about braces inside strings/comments, which for
# these flat sanitizer functions is fine -- and strictly better than before.)
extract_fn() {
  local file="$1" name="$2"
  awk -v fn="$name" '
    index($0, "function " fn "(") == 1 { f = 1 }
    f {
      print
      n = gsub(/{/, "{"); m = gsub(/}/, "}")
      depth += n - m
      if (started && depth <= 0) exit
      if (n > 0) started = 1
    }
  ' "$file"
}

check_fn_pair() {
  local a="$1" b="$2" name="$3"
  if [ ! -f "$a" ] || [ ! -f "$b" ]; then
    echo "⚠️  INV-16 FAILURE: missing file ('$a' or '$b') for the $name check."
    status=1
    return
  fi
  local fa fb
  fa="$(extract_fn "$a" "$name")"
  fb="$(extract_fn "$b" "$name")"
  if [ -z "$fa" ] || [ -z "$fb" ]; then
    echo "⚠️  INV-16 FAILURE: could not extract function $name from '$a' or '$b'"
    echo "    (renamed or re-indented? update scripts/check-duplicated-files.sh)."
    status=1
    return
  fi
  if [ "$fa" != "$fb" ]; then
    echo "⚠️  INV-16 DRIFT: $name differs between '$a' and '$b' — the two copies"
    echo "    must stay identical (F-24). Reconcile before editing either."
    status=1
  fi
}

# Variant of extract_fn for a function that is NOT at column 1 and whose two
# copies differ only in alignment whitespace. dataFilters.js declares its
# copies INSIDE the extraction closure (indented), while cdr-import's are
# top-level, so the column-1 anchor above cannot see them and a byte compare
# would fail on indentation alone. Emits each line with leading/trailing
# whitespace stripped, internal whitespace runs squeezed to one space, and
# blank lines dropped -- so the two copies compare on CODE, not on layout.
# (Squeezing is naive about multi-space runs inside string literals; for these
# two flat numeric helpers that is fine, the same trade-off extract_fn already
# makes for brace counting. If a copy ever grows such a literal, move it to
# check_fn_pair and reconcile the formatting instead.)
extract_fn_normalized() {
  local file="$1" name="$2"
  awk -v fn="$name" '
    $0 ~ ("^[ \t]*function " fn "\\(") { f = 1 }
    f {
      line = $0
      gsub(/[ \t]+/, " ", line)
      sub(/^ /, "", line); sub(/ $/, "", line)
      if (line != "") print line
      n = gsub(/{/, "{"); m = gsub(/}/, "}")
      depth += n - m
      if (started && depth <= 0) exit
      if (n > 0) started = 1
    }
  ' "$file"
}

check_fn_pair_normalized() {
  local a="$1" b="$2" name="$3"
  if [ ! -f "$a" ] || [ ! -f "$b" ]; then
    echo "⚠️  INV-16 FAILURE: missing file ('$a' or '$b') for the $name check."
    status=1
    return
  fi
  local fa fb
  fa="$(extract_fn_normalized "$a" "$name")"
  fb="$(extract_fn_normalized "$b" "$name")"
  if [ -z "$fa" ] || [ -z "$fb" ]; then
    echo "⚠️  INV-16 FAILURE: could not extract function $name from '$a' or '$b'"
    echo "    (renamed or re-indented? update scripts/check-duplicated-files.sh)."
    status=1
    return
  fi
  if [ "$fa" != "$fb" ]; then
    echo "⚠️  INV-16 DRIFT: $name differs between '$a' and '$b' (comparing code,"
    echo "    ignoring indentation/blank lines) — these copies decode the SAME raw"
    echo "    CDR time fields, so a one-sided edit silently diverges the Extraction"
    echo "    Sidebar from the pipeline. Reconcile before editing either."
    status=1
  fi
}

check_pair apps-script/cdr-report/neonWrite.js            apps-script/cdr-import/neonWrite.js
check_pair apps-script/cdr-report/buildDQEHistoricalData.js apps-script/cdr-import/buildDQEHistoricalData.js
check_fn_pair apps-script/cdr-report/neonbackfill.js apps-script/cdr-import/NeonMirror.js sanitizeAbandonedCellForNeon_
check_fn_pair apps-script/cdr-report/neonbackfill.js apps-script/cdr-import/NeonMirror.js sanitizeSlotCellForNeon_
# The THIRD duplication pair (previously unguarded, and it had already
# drifted): the Extraction Sidebar mirrors the pipeline's raw-CSV time
# decoding. dataFilters.js says so in its own header note; nothing enforced
# it until now.
check_fn_pair_normalized apps-script/cdr-report/dataFilters.js apps-script/cdr-import/autoImport.js simulateSplitCol2
check_fn_pair_normalized apps-script/cdr-report/dataFilters.js apps-script/cdr-import/autoImport.js parseDurationDecimal
# ST2 (broad-scan 259, E4): the ONE "which day is this grid, which legs are
# strays" rule (majority date). cdr-import's readers (PIPE-3, the CSR engine +
# repair, the two diagnostics) and cdr-report's overlap audit share it.
check_fn_pair apps-script/cdr-report/queueOverlapAudit.js apps-script/cdr-import/autoImport.js rawGridDayIso_
check_fn_pair apps-script/cdr-report/queueOverlapAudit.js apps-script/cdr-import/autoImport.js rawGridDay_
# PNA-1: the roster-canonical key both QCD rule sets match csr_team under.
check_fn_pair apps-script/cdr-report/dataFilters.js apps-script/cdr-import/autoImport.js csrNameKeyer_

if [ "$status" -eq 0 ]; then
  echo "INV-16 check: duplicated files (neonWrite.js, buildDQEHistoricalData.js), the sanitize*ForNeon_ copies, the dataFilters/autoImport time-decode + csrNameKeyer_ copies and the rawGridDay_ day rule are in sync."
fi

exit "$status"
