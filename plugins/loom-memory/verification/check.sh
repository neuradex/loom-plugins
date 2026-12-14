#!/bin/sh
# Checks the Lean model with the toolchain named in lean-toolchain (elan picks it up).
set -eu
cd "$(dirname "$0")"
out=$(lean EnvGraph.lean 2>&1) || { printf '%s\n' "$out"; exit 1; }
printf '%s\n' "$out"
if printf '%s' "$out" | grep -q 'sorryAx'; then echo "a theorem depends on sorry" >&2; exit 1; fi
if printf '%s' "$out" | grep -qE 'error|warning'; then exit 1; fi
echo "EnvGraph.lean: all theorems checked, no sorry."
