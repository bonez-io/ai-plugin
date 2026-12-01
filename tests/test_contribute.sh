#!/usr/bin/env bash
# Tests for contribute/bonez-contribute.mjs, the one-time session uploader (assertions in contribute.test.mjs).
# BONEZ_CONTRIBUTE_BIN=<path> runs them against a compiled binary instead of the script.
#
#     ./tests/test_contribute.sh

set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

echo "Running bonez-contribute tests..."
node --test "$HERE/contribute.test.mjs"
